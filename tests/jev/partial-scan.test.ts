import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drainOnce } from "../../src/jev/drain";
import type { SystemoneCall } from "../../src/jev/ledger";
import { sha256Hex } from "../../src/lib/hash";

const base = { ts: new Date().toISOString(), site: "fixture", model: "jev", reservation_id: "a".repeat(32) };
const reservation = JSON.stringify({ ...base, kind: "reservation", reserved_input_tokens: 64000, cost_usd: 0.064 }) + "\n";
const reconcile = (tokens: number) => JSON.stringify({ ...base, kind: "reconciliation", input_tokens: tokens, cost_usd: tokens / 1e6 - 0.064 }) + "\n";
let dir: string, a: string, b: string, statePath: string;
const sent: SystemoneCall[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jev-copy-"));
  mkdirSync(join(dir, "copy"));
  a = join(dir, "usage.jsonl");
  b = join(dir, "copy/usage.jsonl");
  statePath = join(dir, "state.json");
  sent.length = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const drain = () => drainOnce({ machine: "fixture", roots: [dir], maxDepth: 1, statePath,
  clickhouse: { async insert(_, rows) { sent.push(...rows as SystemoneCall[]); } } });

test("Jev refuses invalid depth and preserves root-only and default scans", () => {
  writeFileSync(b, reservation);
  const run = (depth?: string) => Bun.spawnSync([process.execPath, "src/jev/main.ts", "--dry-run"], {
    env: { HOME: dir, TOKENLAYER_ENV_FILES: "", TOKENLAYER_MACHINE: "fixture", TOKENLAYER_JEV_ROOTS: dir,
      TOKENLAYER_JEV_STATE: statePath, TOKENLAYER_JEV_MAX_DEPTH: depth, CLICKHOUSE_URL: "http://localhost:1" },
  });
  for (const depth of ["oops", "-1", "1.5", "Infinity"]) {
    const job = run(depth);
    expect(job.exitCode).toBe(2);
    expect(job.stderr.toString().trim()).toMatch(/^tokenlayer-jev: TOKENLAYER_JEV_MAX_DEPTH .+$/);
  }
  for (const depth of ["", "0"]) expect(run(depth).stdout.toString()).toContain("ledgers=0");
  expect(run().stdout.toString()).toContain("ledgers=1");
});

test("the job logs ledger loss once and logs recovery once", async () => {
  writeFileSync(a, reservation);
  await drain();
  const run = () => {
    const job = Bun.spawnSync([process.execPath, "src/jev/main.ts"], {
      env: { HOME: dir, TOKENLAYER_ENV_FILES: "", TOKENLAYER_MACHINE: "fixture",
        TOKENLAYER_JEV_ROOTS: dir, TOKENLAYER_JEV_STATE: statePath, CLICKHOUSE_URL: "http://127.0.0.1:1" },
    });
    expect(job.exitCode).toBe(0);
    return job.stdout.toString();
  };
  renameSync(a, a + ".away");
  const loss = run() + run();
  renameSync(a + ".away", a);
  const recovery = run() + run();
  expect((loss + recovery).match(/missingLedgers=\d+/g)).toEqual(["missingLedgers=1", "missingLedgers=0"]);
});

test("losing the reconciled copy cannot replace measured tokens, but a correction can", async () => {
  writeFileSync(a, reservation);
  writeFileSync(b, reservation + reconcile(1000));
  expect(await drain()).toMatchObject({ duplicates: 1, inserted: 1 });
  renameSync(b, b + ".away");
  await drain();
  expect(sent.map(row => row.input_tokens)).toEqual([1000]);
  writeFileSync(b, reservation + reconcile(2000));
  await drain();
  expect(sent.map(row => row.input_tokens)).toEqual([1000, 2000]);
});

test("a known ledger stays missing across scans, including when unreadable or malformed", async () => {
  writeFileSync(a, "{}\n");
  writeFileSync(b, reservation);
  await drain();
  renameSync(b, b + ".away");
  expect(await drain()).toMatchObject({ missingLedgers: 1, inserted: 0 });
  writeFileSync(b, "broken\n");
  expect(await drain()).toMatchObject({ missingLedgers: 1, invalid: 1 });
  writeFileSync(b, reservation);
  chmodSync(b, 0);
  try { expect(await drain()).toMatchObject({ missingLedgers: 1, readErrors: 1 }); }
  finally { chmodSync(b, 0o600); }
  expect(await drain()).toMatchObject({ missingLedgers: 0, inserted: 0 });
});

test("a legacy orphan learns its kind, gains its reservation and never loses either half", async () => {
  writeFileSync(a, reconcile(1000));
  await drain();
  const hash = sha256Hex(JSON.stringify(sent[0]));
  writeFileSync(statePath, JSON.stringify({ version: 1, rows: { [base.reservation_id]: hash } }));
  expect(await drain()).toMatchObject({ inserted: 0 });
  writeFileSync(a, reconcile(2000));
  await drain();
  writeFileSync(b, reservation);
  await drain();
  renameSync(b, b + ".away");
  expect(await drain()).toMatchObject({ missingLedgers: 1, inserted: 0 });
  expect(sent.map(row => row.accounting_quality)).toEqual(["orphan_reconciliation", "orphan_reconciliation", "measured"]);
});

test("an old hash protects even the first partial scan after upgrade", async () => {
  writeFileSync(a, reservation + reconcile(64000));
  await drain();
  const hash = sha256Hex(JSON.stringify(sent[0]));
  writeFileSync(statePath, JSON.stringify({ version: 1, rows: { [base.reservation_id]: hash } }));
  writeFileSync(a, reservation);
  expect(await drain()).toMatchObject({ inserted: 0, missingLedgers: 0 });
  writeFileSync(a, reservation + reconcile(500));
  expect(await drain()).toMatchObject({ inserted: 1 });
});
