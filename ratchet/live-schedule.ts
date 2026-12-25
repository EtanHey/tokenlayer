// M1 launchd job (every 15 min): run the live ratchet rows and append one outbox line per row per state change.
// TOKENLAYER_RATCHET_OUTBOX is required (no default, so tests never touch the real outbox).
// TOKENLAYER_RATCHET_OVERRIDE='{"row_id": value}' replaces measurements for a forced proof run; never real data.
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
// @ts-expect-error untyped ratchet judge
import { evaluate, parseRows } from './table.mjs';

export type Row = { id: string; command: string; runner: string; direction: 'min' | 'max' | 'pass'; ceiling: number; unit?: string; timeout_s: number };
/**
 * value: null = MISSING (fails); 'skip' = not measurable right now (the M4 asleep), state held, nothing posted.
 * A probe may judge against its own threshold: `threshold` replaces the row's ceiling, null = report only (never
 * fails), and `say` replaces the posted value/threshold with plain words. A probe that judges two sides
 * (claude_burn_2h: under-run on 2 h, over-run on 1 h) prints `fail`, which decides the row outright.
 * With neither `threshold` nor `fail` the row's ceiling judges, and `say` follows the value/threshold instead.
 */
export type Measured = { value: number | null | 'skip'; threshold?: number | null; say?: string; fail?: boolean };
export type Result = Measured & { row: Row; override?: boolean };
export type State = Record<string, 'fail' | 'pass'>;
/** Rows in TWICE whose last run failed and was not posted yet: the value of that run (null = it could not measure). */
export type Waiting = Record<string, number | null>;
/**
 * Rows that post only when two runs in a row fail. ch_live_query_p95_ms: the p95 of 20 reads is the second slowest, so
 * two reads hit by a moment of load fail a run (docs/ratchet.md has the numbers). A run that could not measure counts
 * as a failing one: a query too slow for the row's time limit gives no number at all.
 */
const TWICE = new Set(['ch_live_query_p95_ms']);
const LIVE = /^bun ratchet\/live\.ts ([\w.-]+)$/;

export const liveRows = (rows: Row[]) => rows.filter(r => r.runner === 'm1' && LIVE.exec(r.command)?.[1] === r.id);

export function plan(results: Result[], previous: State, now: Date, before: Waiting = {}) {
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const state: State = {}, waiting: Waiting = {}, lines: string[] = [], reports: Record<string, string> = {};
  const show = (v: number | null) => v === null ? 'MISSING' : String(Number(v.toFixed(3)));
  for (const { row, value, override, threshold, say, fail } of results) {
    if (value === 'skip') {
      if (previous[row.id]) state[row.id] = previous[row.id]!;
      if (row.id in before) waiting[row.id] = before[row.id]!;
      continue;
    }
    const shown = show(value);
    const limit = `${row.direction === 'min' ? '≥' : '≤'} ${row.ceiling}${row.unit ? ` ${row.unit}` : ''}`;
    const text = say && (threshold !== undefined || fail !== undefined) ? say : `value ${shown}, threshold ${limit}${say ? `; ${say}` : ''}`;
    if (say) reports[row.id] = text;
    const judged = threshold == null ? row : { ...row, ceiling: threshold };
    const status = typeof fail === 'boolean' && value !== null ? (fail ? 'fail' : 'pass')
      : threshold === null || (value !== null && evaluate(judged, value)) ? 'pass' : 'fail';
    const news = status !== (previous[row.id] ?? 'pass'), twice = news && status === 'fail' && TWICE.has(row.id);
    if (twice && !(row.id in before)) {
      // The row's state stays 'pass' until something is posted, so a good run after this one posts no "cleared".
      state[row.id] = 'pass';
      waiting[row.id] = value;
      reports[row.id] = `${text}; not posted: posts if the next run fails too`;
      continue;
    }
    state[row.id] = status;
    if (!news) continue;
    lines.push(`### tokenlayer-ratchet → @tokenlayer-lead @orc — ${stamp} ${status === 'fail' ? 'FAIL' : 'cleared'} ${row.id}: ${text}${twice ? `; the run before: ${show(before[row.id]!)}` : ''}${override ? ' (override)' : ''}`);
  }
  return { lines, state, ...(Object.keys(waiting).length ? { waiting } : {}), ...(Object.keys(reports).length ? { reports } : {}) };
}

function measure(row: Row, repo: string): Measured {
  const run = Bun.spawnSync([process.execPath, 'ratchet/live.ts', row.id], { cwd: repo, timeout: row.timeout_s * 1000, stdout: 'pipe', stderr: 'pipe' });
  const last = run.stdout.toString().trim().split('\n').pop() ?? '';
  if (run.exitCode === 0 && last === 'skip') { console.error(`${row.id}: skipped, state held`); return { value: 'skip' }; }
  if (run.exitCode === 0 && last.startsWith('{')) {
    let m: Measured;
    // A fixed text, never the parser's own: it quotes the line.
    try { m = JSON.parse(last); } catch { console.error(`${row.id}: last line is not valid JSON`); return { value: null }; }
    if (typeof m.value === 'number' && Number.isFinite(m.value) && (m.threshold == null || typeof m.threshold === 'number') && typeof m.say === 'string'
      && (m.fail === undefined || typeof m.fail === 'boolean')) return m;
  }
  // Only the exit status is logged: probe errors may carry connection details.
  if (run.exitCode !== 0 || !/^\d+(\.\d+)?(e[+-]?\d+)?$/.test(last)) { console.error(`${row.id}: measurement failed (exit ${run.exitCode})`); return { value: null }; }
  return { value: Number(last) };
}

export function main(env = process.env, now = new Date()) {
  const outbox = env.TOKENLAYER_RATCHET_OUTBOX;
  if (!outbox) throw Error('TOKENLAYER_RATCHET_OUTBOX must name the outbox file');
  const statePath = env.TOKENLAYER_RATCHET_STATE || join(homedir(), '.config/tokenlayer/ratchet-live-state.json');
  const repo = join(import.meta.dir, '..');
  const overrides: Record<string, number | null | 'skip'> = env.TOKENLAYER_RATCHET_OVERRIDE ? JSON.parse(env.TOKENLAYER_RATCHET_OVERRIDE) : {};
  const rows = liveRows(parseRows(JSON.parse(readFileSync(join(repo, 'ratchet/rows.json'), 'utf8'))));
  let previous: State = {}, before: Waiting = {};
  try { ({ rows: previous = {}, waiting: before = {} } = JSON.parse(readFileSync(statePath, 'utf8'))); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  const results = rows.map(row => row.id in overrides ? { row, value: overrides[row.id]!, override: true } : { row, ...measure(row, repo) });
  const { lines, state, waiting = {}, reports } = plan(results, previous, now, before);
  // Append before saving state: a failed append is retried next run, never lost.
  if (lines.length) appendFileSync(outbox, lines.map(line => `\n${line}\n`).join(''));
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(`${statePath}.tmp`, JSON.stringify({ updated_at: now.toISOString(), rows: state, waiting }, null, 2) + '\n', { mode: 0o600 });
  renameSync(`${statePath}.tmp`, statePath);
  console.log(JSON.stringify({ at: now.toISOString(), posted: lines.length, fail: Object.keys(state).filter(id => state[id] === 'fail'), ...(reports ? { say: reports } : {}) }));
}

if (import.meta.main) {
  try { main(); } catch (e) { console.error((e as Error).message); process.exitCode = 1; }
}
