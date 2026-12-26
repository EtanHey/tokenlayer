// M1 launchd job (every 15 min): run the live ratchet rows and append an outbox line per change of state;
// several rows that cannot be measured share one (docs/ratchet.md has every pair of states).
// TOKENLAYER_RATCHET_OUTBOX is required (no default, so tests never touch the real outbox).
// TOKENLAYER_RATCHET_OVERRIDE='{"row_id": value}' replaces measurements for a forced proof run (a value, or what a probe
// prints as JSON); never real data.
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, loadavg } from 'node:os';
import { basename, dirname, join } from 'node:path';
// @ts-expect-error untyped ratchet judge
import { evaluate, parseRows } from './table.mjs';

export type Row = { id: string; command: string; runner: string; direction: 'min' | 'max' | 'pass'; ceiling: number; unit?: string; timeout_s: number; reportOnly?: boolean };
/**
 * Why a row fails, for a row whose one 'fail' can mean things that call for different actions. Fixed words, never a
 * number: the row posts again when its words change, and a reading that only moves must not.
 */
export const CAUSES = ['under', 'over', 'no target', 'answer 401', 'answer 429', 'M1 job', 'M1 threads', 'M4 job', 'M4 threads'] as const;
export type Cause = (typeof CAUSES)[number];
/**
 * value: null = MISSING (fails); 'skip' = not measurable right now (the M4 asleep), state held, nothing posted.
 * 'skip' with `unreadable` (the reason): something answered, and the answer says nothing. Held too, but not for ever.
 * `unread`: first words of the causes this reading could not look at (the M4's, while it sleeps); those stay open.
 * A probe may judge against its own threshold: `threshold` replaces the row's ceiling, null = report only (never
 * fails), and `say` replaces the posted value/threshold with plain words. A probe that judges two sides
 * (claude_burn_2h: under-run on 2 h, over-run on 1 h) prints `fail`, which decides the row outright.
 * With neither `threshold` nor `fail` the row's ceiling judges, and `say` follows the value/threshold instead.
 */
export type Measured = { value: number | null | 'skip'; threshold?: number | null; say?: string; fail?: boolean; cause?: Cause[]; unread?: string[]; unreadable?: string };
/** `load`: the machine's 1-minute load when the row had been read. */
export type Result = Measured & { row: Row; override?: boolean; load?: number };
const STATES = ['fail', 'pass', 'missing', 'fail, missing', 'unknown'] as const;
/**
 * What was posted last. 'fail, missing': over its limit when last measured, and now it cannot be measured. 'unknown':
 * the state was lost, so whatever is measured next is posted.
 */
export type State = Record<string, (typeof STATES)[number]>;
/** Beside the states: why a row fails, and since when (ISO) its answers could not be read. */
export type Memory = { causes?: Record<string, Cause[]>; unreadable?: Record<string, string> };
/**
 * Answers that cannot be read for this long are MISSING. A provider that refuses or a hub that restarts is over in
 * minutes, and an hour is five runs in a row; much longer, and a hub that refuses with room could do so for a working day.
 */
const UNREADABLE_MS = 60 * 60_000;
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

/** NOTE: about the job itself. It opens no alarm, so nothing clears it. */
const outboxLine = (now: Date, word: 'FAIL' | 'cleared' | 'NOTE', text: string) =>
  `### tokenlayer-ratchet → @tokenlayer-lead @orc — ${now.toISOString().replace(/\.\d{3}Z$/, 'Z')} ${word} ${text}`;

export function plan(results: Result[], previous: State, now: Date, before: Waiting = {}, memory: Memory = {}) {
  const state: State = {}, waiting: Waiting = {}, lines: string[] = [], reports: Record<string, string> = {};
  const causes: Record<string, Cause[]> = {}, unreadable: Record<string, string> = {};
  const show = (v: number | null) => v === null ? 'MISSING' : String(Number(v.toFixed(3)));
  const post = (word: 'FAIL' | 'cleared', text: string, override?: boolean) => outboxLine(now, word, `${text}${override ? ' (override)' : ''}`);
  const missing = (s: State) => Object.keys(s).filter(id => s[id]!.endsWith('missing'));
  // gone: could not be measured, news. back: measured again and good. held: a first failing run of a row in TWICE, missing.
  type News = Result & { line: string };
  const gone: News[] = [], back: News[] = [], held: News[] = [];
  for (const result of results) {
    const { row, override, threshold, fail, load } = result, known = memory.causes?.[row.id] ?? [];
    let { value, say } = result;
    if (value === 'skip' && result.unreadable && !row.reportOnly) {
      // A run that could be read, or found the M4 asleep, in between starts the time again.
      const since = Math.min(Date.parse(memory.unreadable?.[row.id] ?? '') || Infinity, now.getTime()), lasted = now.getTime() - since;
      unreadable[row.id] = new Date(since).toISOString();
      if (lasted >= UNREADABLE_MS) { value = null; say = `${result.unreadable}, for ${Math.floor(lasted / 60_000)} min`; }
      else reports[row.id] = `${result.unreadable}; state held, MISSING once this has lasted ${UNREADABLE_MS / 60_000} min`;
    }
    if (value === 'skip') {
      if (previous[row.id] && !row.reportOnly) state[row.id] = previous[row.id]!;
      if (row.id in before) waiting[row.id] = before[row.id]!;
      if (known.length) causes[row.id] = known;
      continue;
    }
    // Open when last looked at, and not looked at now: still open, and the line says so.
    const still = known.filter(c => result.unread?.some(part => c.startsWith(`${part} `)));
    const shown = show(value);
    const limit = `${row.direction === 'min' ? '≥' : '≤'} ${row.ceiling}${row.unit ? ` ${row.unit}` : ''}`;
    const text = (say && (threshold !== undefined || fail !== undefined) ? say : `value ${shown}, threshold ${limit}${say ? `; ${say}` : ''}`)
      + (still.length ? `; not looked at now, still open: ${still.join(', ')}` : '');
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
    const cause = status === 'fail' ? CAUSES.filter(c => result.cause?.includes(c) || still.includes(c)) : status === 'fail, missing' ? known : [];
    if (cause.length) causes[row.id] = cause;
    // Still failing for the same reason is no news; failing for another one is (a state file without causes: once more).
    if (status === was && !(status === 'fail' && cause.join() !== known.join())) continue;
    const line = post(status === 'pass' ? 'cleared' : 'FAIL', `${row.id}: ${text}${twice ? `; the run before: ${show(before[row.id]!)}` : ''}`, override);
    // A row over its limit has its own line, and so has the end of an alarm that was open when the row went missing.
    if (value === null) gone.push({ ...result, line });
    else if (status === 'pass' && (was === 'missing' || was === 'unknown')) back.push({ ...result, line });
    else lines.push(line);
  }
  // A row taken out of the table (renamed, or made report-only) with its alarm open: nothing would ever close it. Not called good.
  const listed = new Set(results.filter(r => !r.row.reportOnly).map(r => r.row.id));
  for (const id of Object.keys(previous)) if (previous[id] !== 'pass' && !listed.has(id)) lines.push(post('cleared', `${id}: no longer checked`));
  // After the lines above, so a real alarm is never below this one.
  const list = (ids: string[]) => ids.join(', ');
  const share = (word: 'FAIL' | 'cleared', news: News[], text: string, more: string) => {
    const loads = news.flatMap(n => n.load ?? []);
    lines.push(post(word, `${text}: ${list(news.map(n => n.row.id))}${loads.length ? `; load ${Math.max(...loads).toFixed(1)}` : ''}${more}`, news.some(n => n.override)));
  };
  if (gone.length + held.length > 1 && missing(state).length + held.length >= SEVERAL) {
    // A held row is named here too: this line is posted anyway, and it says how many could not be measured.
    for (const { row } of held) { state[row.id] = 'missing'; delete waiting[row.id]; delete reports[row.id]; }
    const news = [...gone, ...held], total = missing(state).length, open = news.map(n => n.row.id).filter(id => state[id] === 'fail, missing');
    share('FAIL', news, total > news.length ? `${news.length} more rows could not be measured, ${total} in all` : `${total} rows could not be measured`,
      open.length ? `; over the limit when last measured: ${list(open)}` : '');
  } else lines.push(...gone.map(n => n.line));
  if (back.length > 1 && missing(previous).length + Object.values(previous).filter(s => s === 'unknown').length >= SEVERAL) {
    const still = missing(state);
    share('cleared', back, `${back.length} rows, measured again and good`, still.length ? `; still not measured: ${list(still)}` : '');
  } else lines.push(...back.map(n => n.line));
  const some = <T extends object>(kept: T) => Object.keys(kept).length ? kept : undefined;
  return { lines, state, ...(some(waiting) && { waiting }), ...(some(reports) && { reports }), ...(some(causes) && { causes }), ...(some(unreadable) && { unreadable }) };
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
      && (m.fail === undefined || typeof m.fail === 'boolean') && (m.cause === undefined || areCauses(m.cause)) && (m.unread === undefined || areTexts(m.unread))) return m;
    if (m.value === 'skip' && m.unreadable && typeof m.unreadable === 'string') return { value: 'skip', unreadable: m.unreadable };
  }
  // Only the exit status is logged: probe errors may carry connection details.
  if (run.exitCode !== 0 || !/^\d+(\.\d+)?(e[+-]?\d+)?$/.test(last)) { console.error(`${row.id}: measurement failed (exit ${run.exitCode})`); return { value: null }; }
  return { value: Number(last) };
}

const areTexts = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === 'string');
const areCauses = (v: unknown) => Array.isArray(v) && v.every(x => CAUSES.includes(x));

type Saved = Memory & { version?: number; rows?: State; waiting?: Waiting; unsent?: string[] };
/** The state file, or undefined when any part of it is not what this job (or one before it) writes. */
function readState(text: string): Saved | undefined {
  let s: Record<string, unknown>;
  try { s = JSON.parse(text); } catch { return undefined; }
  const record = (v: unknown, ok: (x: unknown) => boolean) => typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every(ok);
  const optional = (v: unknown, ok: (x: unknown) => boolean) => v === undefined || record(v, ok);
  return record(s, () => true) && (s.version === undefined ? optional : record)(s.rows, v => STATES.includes(v as State[string]))
    && (s.version === undefined || typeof s.version === 'number') && optional(s.waiting, v => v === null || typeof v === 'number')
    && optional(s.causes, areCauses) && optional(s.unreadable, v => typeof v === 'string' && Number.isFinite(Date.parse(v)))
    && (s.unsent === undefined || areTexts(s.unsent)) ? s as Saved : undefined;
}
/** The whole lines in a damaged file: only those not sent yet are ever saved. Matches a JSON string, so parsing it never throws. */
const linesIn = (text: string): string[] =>
  (text.match(/"### tokenlayer-ratchet (?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/g) ?? []).map(line => JSON.parse(line));
/** Beside the new one under one fixed name, so there is never more than the last. Moved when it cannot be copied. */
function keepDamaged(path: string): boolean {
  for (const keep of [copyFileSync, renameSync]) try { keep(path, `${path}.damaged`); return true; } catch { /* The other one, or none. */ }
  return false;
}

export function main(env = process.env, now = new Date()) {
  const outbox = env.TOKENLAYER_RATCHET_OUTBOX;
  if (!outbox) throw Error('TOKENLAYER_RATCHET_OUTBOX must name the outbox file');
  const statePath = env.TOKENLAYER_RATCHET_STATE || join(homedir(), '.config/tokenlayer/ratchet-live-state.json');
  const repo = join(import.meta.dir, '..');
  const overrides: Record<string, Measured['value'] | Measured> = env.TOKENLAYER_RATCHET_OVERRIDE ? JSON.parse(env.TOKENLAYER_RATCHET_OVERRIDE) : {};
  const rows = liveRows(parseRows(JSON.parse(readFileSync(join(repo, 'ratchet/rows.json'), 'utf8'))));
  const read = (path: string, none: string) => {
    try { return readFileSync(path, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; return none; }
  };
  // A state that says nothing must not stop the job: that would silence every row for as long as the file is there.
  let text = '', found: Saved | undefined;
  try { text = read(statePath, '{}'); found = readState(text); } catch { /* It is there and cannot be opened: as damaged. */ }
  const note = found ? [] : [outboxLine(now, 'NOTE', `the alarm job's saved state was damaged (${keepDamaged(statePath) ? `kept as ${basename(statePath)}.damaged` : 'no copy could be kept'}): `
    + 'every row is posted afresh when it is next measured, so an open alarm may be repeated')];
  // Every row unknown, not only those that cannot be read: a file that is wrong in one place vouches for no other.
  const { version, rows: saved = {}, waiting: before = {}, unsent = [], causes, unreadable } = found ?? { version: 3, rows: Object.fromEntries(rows.filter(r => !r.reportOnly).map(r => [r.id, 'unknown' as const])), unsent: linesIn(text) };
  // Without a version the job before this one wrote it, and its 'fail' also meant "could not be measured". Read as
  // missing, a row that is over its limit posts (at worst twice); read as over, it would stay silent.
  const previous: State = version ? saved : Object.fromEntries(Object.entries(saved).map(([id, s]) => [id, s === 'fail' ? 'missing' : s]));
  // Before version 3 the row in TWICE was timed by the probe's own clock, not by the store's. A slow run by that clock is
  // not the first of two; a run that could not measure is one by either.
  const failedBefore: Waiting = (version ?? 0) >= 3 ? before : Object.fromEntries(Object.entries(before).filter(([, v]) => v === null));
  // The load is read right after each row: a run can take minutes, and the load at its end may say nothing of the cause.
  const forced = (v: Measured['value'] | Measured): Measured => v !== null && typeof v === 'object' ? v : { value: v };
  const results = rows.map(row => ({ row, ...(row.id in overrides ? { ...forced(overrides[row.id]!), override: true } : measure(row, repo)), load: loadavg()[0]! }));
  const { lines, state, waiting = {}, reports, ...memory } = plan(results, previous, now, failedBefore, { causes, unreadable });
  const save = (unsent: string[]) => {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(`${statePath}.tmp`, JSON.stringify({ version: 3, updated_at: now.toISOString(), rows: state, waiting, ...memory, ...(unsent.length ? { unsent } : {}) }, null, 2) + '\n', { mode: 0o600 });
    renameSync(`${statePath}.tmp`, statePath);
  };
  // The new state is saved with its lines before they are appended, and without them after. A run that finds lines there
  // was preceded by one that was killed or could not append: it posts those the outbox does not have yet.
  const sent = unsent.length ? read(outbox, '') : '';
  const due = [...unsent.filter(line => !sent.includes(`\n${line}\n`)), ...note, ...lines];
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
