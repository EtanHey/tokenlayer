import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { replaceFileSync } from "../lib/atomic-write";
import { sha256Hex } from "../lib/hash";
import { foldCalls, parseLedgerText, type LedgerLine, type SystemoneCall } from "./ledger";

export const TABLE = "systemone_calls";
const SKIP = new Set(["node_modules", ".git"]);

export type JevDrainOptions = {
  machine: string;
  roots: string[];
  maxDepth: number;
  /** Content hash per reservation_id already confirmed by ClickHouse. */
  statePath: string;
  clickhouse: { insert(table: string, rows: readonly unknown[], dedupToken?: string): Promise<void> };
  dryRun?: boolean;
};

export type JevDrainResult = {
  ledgers: number; lines: number; reservations: number; reconciliations: number; invalid: number;
  duplicates: number; calls: number; inserted: number; unreconciled: number;
  missingLedgers: number; readErrors: number;
  ledgerCountsChanged?: true;
};

type State = {
  version: 1; rows: Record<string, string>; ledgers?: string[];
  missingLedgers?: number; readErrors?: number;
};

/** Every `usage.jsonl` under the roots, at most maxDepth directories down, without following symlinks. */
export function findLedgers(roots: string[], maxDepth: number): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; } // read-failure: Known ledgers stay tracked as missing for the next scan.
    for (const e of entries) {
      if (e.isFile() && e.name === "usage.jsonl") found.push(join(dir, e.name));
      else if (e.isDirectory() && depth < maxDepth && !SKIP.has(e.name)) walk(join(dir, e.name), depth + 1);
    }
  };
  for (const root of roots) walk(root, 0);
  return [...new Set(found)].sort();
}

function loadState(path: string): State {
  if (!existsSync(path)) return { version: 1, rows: {} };
  const parsed = JSON.parse(readFileSync(path, "utf8")) as State;
  if (parsed.version !== 1 || typeof parsed.rows !== "object") throw new Error(`unrecognised jev drain state in ${path}`);
  return parsed;
}

function saveState(path: string, state: State): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  replaceFileSync(path, JSON.stringify(state), 0o600);
}

const rowHash = (row: SystemoneCall) => sha256Hex(JSON.stringify(row));

// Keep the common (complete) case as a bare hash. A legacy bare hash could also
// be partial, so only learn its kind from an exact match or a complete replacement.
function stamp(row: SystemoneCall, hash: string): string {
  if (row.reserved_at === null) return "O" + hash;
  if (row.reconciled_at === null) return "R" + hash;
  return hash;
}

/**
 * Read every Jev ledger whole (they are small), fold to one row per call, and insert only rows whose
 * content changed since ClickHouse last confirmed them. ReplacingMergeTree(ingested_at) keyed by
 * reservation_id keeps the newest row, so never send a partial replacement for a complete call.
 */
export async function drainOnce(opts: JevDrainOptions): Promise<JevDrainResult> {
  const ledgers: { path: string; lines: LedgerLine[] }[] = [];
  const state = loadState(opts.statePath);
  const known = new Set(state.ledgers);
  const missing = new Set(known);
  let readErrors = 0;
  let lines = 0;
  let invalid = 0;
  for (const path of findLedgers(opts.roots, opts.maxDepth)) {
    let text: string;
    try { text = readFileSync(path, "utf8"); } catch { readErrors++; continue; } // read-failure: Count the error and retain previous row stamps for retry.
    const parsed = parseLedgerText(text);
    if (!parsed.lines.length && !known.has(path)) continue; // another tool's usage.jsonl
    lines += parsed.total;
    invalid += parsed.invalid;
    if (!parsed.lines.length) continue;
    known.add(path);
    missing.delete(path);
    ledgers.push({ path, lines: parsed.lines });
  }
  const { calls, duplicates } = foldCalls(opts.machine, ledgers);
  const ledgerCountsChanged = missing.size !== (state.missingLedgers ?? 0) || readErrors !== (state.readErrors ?? 0);
  let dirty = ledgerCountsChanged || known.size !== (state.ledgers?.length ?? 0);
  const changed = calls.filter((row) => {
    const previous = state.rows[row.reservation_id];
    const hash = rowHash(row);
    const next = stamp(row, hash);
    if (previous === next) return false;
    if (previous === hash) {
      state.rows[row.reservation_id] = next;
      dirty = true;
      return false;
    }
    // Partial rows may correct their own kind, but cannot discard either half.
    return !previous || next === hash || previous[0] === next[0];
  });
  if (changed.length && !opts.dryRun) {
    const hashes = changed.map((row) => `${row.reservation_id}:${rowHash(row)}`);
    await opts.clickhouse.insert(TABLE, changed, `jev:${sha256Hex(hashes.join("\n"))}`);
    for (const row of changed) state.rows[row.reservation_id] = stamp(row, rowHash(row));
    dirty = true;
  }
  if (dirty && !opts.dryRun) {
    state.ledgers = [...known];
    state.missingLedgers = missing.size;
    state.readErrors = readErrors;
    saveState(opts.statePath, state);
  }
  const all = ledgers.flatMap((l) => l.lines);
  return {
    ledgers: ledgers.length, lines, missingLedgers: missing.size, readErrors,
    ...(ledgerCountsChanged && { ledgerCountsChanged: true as const }),
    reservations: all.filter((l) => l.kind === "reservation").length,
    reconciliations: all.filter((l) => l.kind === "reconciliation").length,
    invalid, duplicates, calls: calls.length,
    inserted: opts.dryRun ? 0 : changed.length,
    unreconciled: calls.filter((c) => c.accounting_quality === "unreconciled").length,
  };
}
