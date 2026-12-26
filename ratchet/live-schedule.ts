// M1 launchd job (every 15 min): run the live ratchet rows and append an outbox line per change of state;
// several rows that cannot be measured share one (docs/ratchet.md has every pair of states).
// TOKENLAYER_RATCHET_OUTBOX is required (no default, so tests never touch the real outbox).
// TOKENLAYER_RATCHET_OVERRIDE='{"row_id": value}' replaces measurements for a forced proof run; never real data.
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, loadavg } from 'node:os';
import { dirname, join } from 'node:path';
// @ts-expect-error untyped ratchet judge
import { evaluate, parseRows } from './table.mjs';

export type Row = { id: string; command: string; runner: string; direction: 'min' | 'max' | 'pass'; ceiling: number; unit?: string; timeout_s: number; reportOnly?: boolean };
/**
 * value: null = MISSING (fails); 'skip' = not measurable right now (the M4 asleep), state held, nothing posted.
 * A probe may judge against its own threshold: `threshold` replaces the row's ceiling, null = report only (never
 * fails), and `say` replaces the posted value/threshold with plain words. A probe that judges two sides
 * (claude_burn_2h: under-run on 2 h, over-run on 1 h) prints `fail`, which decides the row outright.
 * With neither `threshold` nor `fail` the row's ceiling judges, and `say` follows the value/threshold instead.
 */
export type Measured = { value: number | null | 'skip'; threshold?: number | null; say?: string; fail?: boolean };
/** `load`: the machine's 1-minute load when the row had been read. */
export type Result = Measured & { row: Row; override?: boolean; load?: number };
/** What was posted last. 'fail, missing': over its limit when last measured, and now it cannot be measured. */
export type State = Record<string, 'fail' | 'pass' | 'missing' | 'fail, missing'>;
/**
 * From this many rows that cannot be measured, those that go missing (or come back) in one run share one line. One
 * broken probe takes two rows with it (both hub latencies, a Mac's two heartbeats), and two lines bury nothing; three
 * have a cause in common, like an overloaded Mac.
 */
const SEVERAL = 3;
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
  const post = (word: 'FAIL' | 'cleared', text: string, override?: boolean) => `### tokenlayer-ratchet → @tokenlayer-lead @orc — ${stamp} ${word} ${text}${override ? ' (override)' : ''}`;
  const missing = (s: State) => Object.keys(s).filter(id => s[id]!.endsWith('missing'));
  // gone: could not be measured, news. back: measured again and good. held: a first failing run of a row in TWICE, missing.
  type News = Result & { line: string };
  const gone: News[] = [], back: News[] = [], held: News[] = [];
  for (const result of results) {
    const { row, value, override, threshold, say, fail, load } = result;
    if (value === 'skip') {
      if (say) reports[row.id] = `skipped, state held; ${say}`;
      if (previous[row.id] && !row.reportOnly) state[row.id] = previous[row.id]!;
      if (row.id in before) waiting[row.id] = before[row.id]!;
      continue;
    }
    const shown = show(value);
    const limit = `${row.direction === 'min' ? '≥' : '≤'} ${row.ceiling}${row.unit ? ` ${row.unit}` : ''}`;
    const text = say && (threshold !== undefined || fail !== undefined) ? say : `value ${shown}, threshold ${limit}${say ? `; ${say}` : ''}`;
    if (say) reports[row.id] = text;
    if (row.reportOnly) {
      // Its reading is in the job's log at every run, MISSING included. It has no state, so it never fails and never posts.
      const over = value !== null && !evaluate(row, value) ? '; over the limit' : '';
      reports[row.id] = `${text}${over}${load === undefined ? '' : `; load ${load.toFixed(1)}`}; report only`;
      continue;
    }
    const judged = threshold == null ? row : { ...row, ceiling: threshold };
    const was = previous[row.id] ?? 'pass';
    const status = value === null ? (was.startsWith('fail') ? 'fail, missing' : 'missing')
      : typeof fail === 'boolean' ? (fail ? 'fail' : 'pass')
      : threshold === null || evaluate(judged, value) ? 'pass' : 'fail';
    const twice = TWICE.has(row.id) && was === 'pass' && status !== 'pass';
    if (twice && !(row.id in before)) {
      // The row's state stays 'pass' until something is posted, so a good run after this one posts no "cleared".
      state[row.id] = 'pass';
      waiting[row.id] = value;
      reports[row.id] = `${text}; not posted: posts if the next run fails too`;
      if (value === null) held.push({ ...result, line: '' });
      continue;
    }
    state[row.id] = status;
    if (status === was) continue;
    const line = post(status === 'pass' ? 'cleared' : 'FAIL', `${row.id}: ${text}${twice ? `; the run before: ${show(before[row.id]!)}` : ''}`, override);
    // A row over its limit has its own line, and so has the end of an alarm that was open when the row went missing.
    if (value === null) gone.push({ ...result, line });
    else if (status === 'pass' && was === 'missing') back.push({ ...result, line });
    else lines.push(line);
  }
  // A row taken out of the table (renamed, or made report-only) with its alarm open: nothing would ever close it. Not called good.
  const listed = new Set(results.filter(r => !r.row.reportOnly).map(r => r.row.id));
  for (const id of Object.keys(previous)) if (previous[id] !== 'pass' && !listed.has(id)) lines.push(post('cleared', `${id}: no longer checked`));
  // After the lines above, so a real alarm is never below this one.
  const list = (ids: string[]) => ids.join(', ');
  const share = (word: 'FAIL' | 'cleared', news: News[], text: string, more: string) => {
    const loads = news.flatMap(n => n.load ?? []);
    const names = news.map(n => n.value === null && n.say ? `${n.row.id} (${n.say})` : n.row.id);
    lines.push(post(word, `${text}: ${list(names)}${loads.length ? `; load ${Math.max(...loads).toFixed(1)}` : ''}${more}`, news.some(n => n.override)));
  };
  if (gone.length + held.length > 1 && missing(state).length + held.length >= SEVERAL) {
    // A held row is named here too: this line is posted anyway, and it says how many could not be measured.
    for (const { row } of held) { state[row.id] = 'missing'; delete waiting[row.id]; delete reports[row.id]; }
    const news = [...gone, ...held], total = missing(state).length, open = news.map(n => n.row.id).filter(id => state[id] === 'fail, missing');
    share('FAIL', news, total > news.length ? `${news.length} more rows could not be measured, ${total} in all` : `${total} rows could not be measured`,
      open.length ? `; over the limit when last measured: ${list(open)}` : '');
  } else lines.push(...gone.map(n => n.line));
  if (back.length > 1 && missing(previous).length >= SEVERAL) {
    const still = missing(state);
    share('cleared', back, `${back.length} rows, measured again and good`, still.length ? `; still not measured: ${list(still)}` : '');
  } else lines.push(...back.map(n => n.line));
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
    if ((m.value === null || m.value === 'skip') && typeof m.say === 'string') return { value: m.value, say: m.say };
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
  const read = (path: string, none: string) => {
    try { return readFileSync(path, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; return none; }
  };
  const { version, rows: saved = {}, waiting: before = {}, unsent = [] } = JSON.parse(read(statePath, '{}')) as { version?: number; rows?: State; waiting?: Waiting; unsent?: string[] };
  // Without a version the job before this one wrote it, and its 'fail' also meant "could not be measured". Read as
  // missing, a row that is over its limit posts (at worst twice); read as over, it would stay silent.
  const previous: State = version ? saved : Object.fromEntries(Object.entries(saved).map(([id, s]) => [id, s === 'fail' ? 'missing' : s]));
  // Before version 3 the row in TWICE was timed by the probe's own clock, not by the store's. A slow run by that clock is
  // not the first of two; a run that could not measure is one by either.
  const failedBefore: Waiting = (version ?? 0) >= 3 ? before : Object.fromEntries(Object.entries(before).filter(([, v]) => v === null));
  // The load is read right after each row: a run can take minutes, and the load at its end may say nothing of the cause.
  const results = rows.map(row => ({ row, ...(row.id in overrides ? { value: overrides[row.id]!, override: true } : measure(row, repo)), load: loadavg()[0]! }));
  const { lines, state, waiting = {}, reports } = plan(results, previous, now, failedBefore);
  const save = (unsent: string[]) => {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(`${statePath}.tmp`, JSON.stringify({ version: 3, updated_at: now.toISOString(), rows: state, waiting, ...(unsent.length ? { unsent } : {}) }, null, 2) + '\n', { mode: 0o600 });
    renameSync(`${statePath}.tmp`, statePath);
  };
  // The new state is saved with its lines before they are appended, and without them after. A run that finds lines there
  // was preceded by one that was killed or could not append: it posts those the outbox does not have yet.
  const sent = unsent.length ? read(outbox, '') : '';
  const due = [...unsent.filter(line => !sent.includes(`\n${line}\n`)), ...lines];
  // A state that cannot be saved must not silence an alarm: it is posted, and the save below reports the error.
  try { save(due); } catch (e) { if (!due.length) throw e; }
  if (due.length) {
    appendFileSync(outbox, due.map(line => `\n${line}\n`).join(''));
    save([]);
  }
  console.log(JSON.stringify({ at: now.toISOString(), posted: due.length, fail: Object.keys(state).filter(id => state[id] !== 'pass'), ...(reports ? { say: reports } : {}) }));
}

if (import.meta.main) {
  try { main(); } catch (e) { console.error((e as Error).message); process.exitCode = 1; }
}
