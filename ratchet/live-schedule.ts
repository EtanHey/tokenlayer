// M1 launchd job (every 15 min): run the live ratchet rows and append an outbox line per change of state;
// several rows that cannot be measured share one (docs/ratchet.md has every pair of states).
// TOKENLAYER_RATCHET_OUTBOX is required (no default, so tests never touch the real outbox).
// TOKENLAYER_RATCHET_OVERRIDE='{"row_id": value}' replaces measurements for a forced proof run (a value, or what a probe
// prints as JSON); never real data.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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
 * `unread`: causes, or their first words, that this reading could not look at (the M4's, while it sleeps); those stay
 * open and all others have ended, also with 'skip' (then `say` is its reason). Without `unread`, 'skip' ends none.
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
/** Beside the states: why a row fails, and since when (ISO) and for how many runs in a row its answers could not be read. */
export type Memory = { causes?: Record<string, Cause[]>; unreadable?: Record<string, { since: string; runs: number }> };
/**
 * Answers that cannot be read for this long, and in this many runs in a row, are MISSING. A provider that refuses or a hub
 * that restarts is over in minutes; much longer, and a hub that refuses with room could do so for a working day. The runs
 * count too: two readings with a sleeping Mac or a corrected clock between them prove no hour.
 */
const UNREADABLE_MIN = 60, UNREADABLE_RUNS = 5;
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
  `### tokenlayer-ratchet → @tokenlayer-lead @orc — ${now.toISOString().replace(/\.\d{3}Z$/, 'Z')} ${word} ${text.replace(/[\x00-\x1f\x7f]+/g, ' ')}`;
const DAMAGED = "the alarm job's saved state was damaged";
/** What `outboxLine` makes, whole: the sender, [1] the time, then [2] the word and a row or several, or the note. */
const OWN = new RegExp(String.raw`^### tokenlayer-ratchet → @tokenlayer-lead @orc — (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ) (?:(FAIL|cleared) `
  + String.raw`(?:[\w.-]+|\d+ (?:more )?rows(?: could not be measured(?:, \d+ in all)?|, measured again and good)): |NOTE ${DAMAGED} )[^\x00-\x1f\x7f]+$`);

export function plan(results: Result[], previous: State, now: Date, before: Waiting = {}, memory: Memory = {}) {
  const state: State = {}, waiting: Waiting = {}, lines: string[] = [], reports: Record<string, string> = {};
  const causes: Record<string, Cause[]> = {}, unreadable: NonNullable<Memory['unreadable']> = {};
  const show = (v: number | null) => v === null ? 'MISSING' : String(Number(v.toFixed(3)));
  const post = (word: 'FAIL' | 'cleared', text: string, override?: boolean) => outboxLine(now, word, `${text}${override ? ' (override)' : ''}`);
  const missing = (s: State) => Object.keys(s).filter(id => s[id]!.endsWith('missing'));
  // gone: could not be measured, news. back: measured again and good. held: a first failing run of a row in TWICE, missing.
  type News = Result & { line: string };
  const gone: News[] = [], back: News[] = [], held: News[] = [];
  for (const result of results) {
    const { row, override, threshold, load } = result, known = memory.causes?.[row.id] ?? [];
    let { value, say, fail } = result;
    // Open when last looked at, and not looked at now: still open, and the line says so.
    const still = known.filter(c => result.unread?.some(part => c === part || c.startsWith(`${part} `)));
    // Without `unread` the probe does not say what it looked at, so nothing has ended.
    const open = result.unread ? still : known;
    if (value === 'skip' && result.unreadable && !row.reportOnly) {
      // A run that could be read, or found the M4 asleep, in between starts the count again; a clock set back, the time.
      const earlier = memory.unreadable?.[row.id], runs = (earlier?.runs ?? 0) + 1;
      const since = Math.min(earlier ? Date.parse(earlier.since) : Infinity, now.getTime());
      // Rounded: the job does not start to the second.
      const lasted = Math.round((now.getTime() - since) / 60_000);
      unreadable[row.id] = { since: new Date(since).toISOString(), runs };
      if (lasted >= UNREADABLE_MIN && runs >= UNREADABLE_RUNS) { value = null; say = `${result.unreadable}, for ${lasted} min`; }
      else say = `${result.unreadable}; MISSING after ${UNREADABLE_MIN} min and ${UNREADABLE_RUNS} runs like this`;
    }
    // A fault whose own part was read and is well has ended, whatever else could not be looked at.
    if (value === 'skip' && open.length < known.length) {
      value = open.length; fail = open.length > 0; say = `nothing is wrong where the job could look (${result.unreadable ?? say})`;
    }
    if (value === 'skip') {
      if (say && !row.reportOnly) reports[row.id] = `state held: ${say}`;
      if (previous[row.id] && !row.reportOnly) state[row.id] = previous[row.id]!;
      if (row.id in before) waiting[row.id] = before[row.id]!;
      if (known.length) causes[row.id] = known;
      continue;
    }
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
    const status = value === null ? (was.startsWith('fail') && !(known.length && !open.length) ? 'fail, missing' : 'missing')
      : typeof fail === 'boolean' ? (fail ? 'fail' : 'pass')
      : threshold === null || evaluate(judged, value) ? 'pass' : 'fail';
    const twice = TWICE.has(row.id) && (was === 'pass' || was === 'unknown') && status !== 'pass';
    if (twice && !(row.id in before)) {
      // The row's state stays until something is posted, so a good run after this one posts no "cleared" ('unknown': one).
      state[row.id] = was;
      waiting[row.id] = value;
      reports[row.id] = `${text}; not posted: posts if the next run fails too`;
      if (value === null) held.push({ ...result, line: '' });
      continue;
    }
    state[row.id] = status;
    const cause = status === 'fail' ? CAUSES.filter(c => result.cause?.includes(c) || still.includes(c)) : status === 'fail, missing' ? open : [];
    if (cause.length) causes[row.id] = cause;
    if (value === null && was.endsWith('missing')) continue;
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
    if (m.value === null && typeof m.say === 'string') return { value: null, say: m.say };
    if (typeof m.value === 'number' && Number.isFinite(m.value) && (m.threshold == null || typeof m.threshold === 'number') && typeof m.say === 'string'
      && (m.fail === undefined || typeof m.fail === 'boolean') && (m.cause === undefined || areCauses(m.cause)) && (m.unread === undefined || areTexts(m.unread))) return m;
    const { say, unreadable, unread } = m;
    if (m.value === 'skip' && (say || unreadable) && [say, unreadable].every(t => t === undefined || typeof t === 'string') && (unread === undefined || areTexts(unread))) return { value: 'skip', say, unreadable, unread };
  }
  // Only the exit status is logged: probe errors may carry connection details.
  if (run.exitCode !== 0 || !/^\d+(\.\d+)?(e[+-]?\d+)?$/.test(last)) { console.error(`${row.id}: measurement failed (exit ${run.exitCode})`); return { value: null }; }
  return { value: Number(last) };
}

const areTexts = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === 'string');
const areCauses = (v: unknown) => Array.isArray(v) && v.every(x => CAUSES.includes(x));

type Saved = Memory & { version?: number; updated_at?: unknown; rows?: State; waiting?: Waiting; unsent?: string[] };
/** The state file, or undefined when any part of it is not what this job (or one before it) writes. */
function readState(text: string): Saved | undefined {
  let s: Record<string, unknown>;
  try { s = JSON.parse(text); } catch { return undefined; }
  const record = (v: unknown, ok: (x: unknown) => boolean) => typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every(ok);
  const optional = (v: unknown, ok: (x: unknown) => boolean) => v === undefined || record(v, ok);
  return record(s, () => true) && (s.version === undefined ? optional : record)(s.rows, v => STATES.includes(v as State[string]))
    && (s.version === undefined || typeof s.version === 'number') && optional(s.waiting, v => v === null || typeof v === 'number')
    && optional(s.causes, areCauses) && optional(s.unreadable, isCount)
    && (s.unsent === undefined || (areTexts(s.unsent) && (s.unsent as string[]).every(line => OWN.test(line)))) ? s as Saved : undefined;
}
const isCount = (v: unknown) => {
  const { since, runs } = (v ?? {}) as { since?: unknown; runs?: unknown };
  return typeof since === 'string' && Number.isFinite(Date.parse(since)) && Number.isInteger(runs);
};
/**
 * The lines not sent yet in a damaged text: whole strings directly in the list `unsent` of the outermost object, and only
 * those of the shape this job writes. Read sign by sign: the text is no JSON, and a string in it may look like a list.
 */
function linesIn(text: string): string[] {
  const lines: string[] = [], end = /\s*(?:[,\]]|$)/y;
  let depth = 0, inUnsent = false, last = '';
  for (let i = 0; i < text.length; i++) {
    let sign = text[i]!;
    if (/\s/.test(sign)) continue;
    if (sign === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      sign = text.slice(start, i + 1);
      end.lastIndex = i + 1;
      if (inUnsent && depth === 2 && end.test(text)) try { lines.push(JSON.parse(sign)); } catch { /* Cut off, or not a JSON string. */ }
    } else if (sign === '[' || sign === '{') {
      if (++depth === 2) inUnsent = sign === '[' && last === '"unsent":';
    } else if (sign === ']' || sign === '}') depth--;
    last = sign === ':' ? `${last}:` : sign;
  }
  return lines.filter(line => OWN.test(line));
}
/** Beside the new one under one fixed name, so there is never more than the last. Moved when it cannot be copied. */
function keepDamaged(path: string): boolean {
  for (const keep of [copyFileSync, renameSync]) try { keep(path, `${path}.damaged`); return true; } catch { /* The other one, or none. */ }
  return false;
}
/** This job's own lines in the text of the outbox. */
const told = (text: string): { at: number; word?: string; line: string }[] => text.split('\n').flatMap(line => {
  const own = OWN.exec(line);
  return own ? [{ at: Date.parse(own[1]!), word: own[2], line }] : [];
});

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
  const note = found ? [] : [outboxLine(now, 'NOTE', `${DAMAGED} (${keepDamaged(statePath) ? `kept as ${basename(statePath)}.damaged` : 'no copy could be kept'}): `
    + 'every row is posted afresh when it is next measured, so an open alarm may be repeated')];
  // Every row unknown, not only those that cannot be read: a file that is wrong in one place vouches for no other.
  const { version, updated_at, rows: saved = {}, waiting: before = {}, unsent = [], causes, unreadable }: Saved = found ?? { version: 3, rows: Object.fromEntries(rows.filter(r => !r.reportOnly).map(r => [r.id, 'unknown' as const])), unsent: linesIn(text) };
  // Without a version the job before this one wrote it, and its 'fail' also meant "could not be measured". Read as
  // missing, a row that is over its limit posts (at worst twice); read as over, it would stay silent.
  const previous: State = version ? { ...saved } : Object.fromEntries(Object.entries(saved).map(([id, s]) => [id, s === 'fail' ? 'missing' : s]));
  // Before version 3 the row in TWICE was timed by the probe's own clock, not by the store's. A slow run by that clock is
  // not the first of two; a run that could not measure is one by either.
  const failedBefore: Waiting = (version ?? 0) >= 3 ? before : Object.fromEntries(Object.entries(before).filter(([, v]) => v === null));
  // The load is read right after each row: a run can take minutes, and the load at its end may say nothing of the cause.
  const forced = (v: Measured['value'] | Measured): Measured => v !== null && typeof v === 'object' ? v : { value: v };
  const results = rows.map(row => ({ row, ...(row.id in overrides ? { ...forced(overrides[row.id]!), override: true } : measure(row, repo)), load: loadavg()[0]! }));
  // Read after the rows, which can take minutes. An outbox that is there and cannot be read is not an empty one: only a run
  // that can read it knows what it has.
  let posted: ReturnType<typeof told> = [], blocked: { error: unknown } | undefined;
  try { posted = told(read(outbox, '')); } catch (error) { blocked = { error }; }
  // The waiting lines are appended in their order. So from the first that is not there, behind the one before it, none is:
  // one that looks the same is older, from before the clock was set back.
  const places = unsent.map(line => posted.map(l => l.line).lastIndexOf(line));
  const gap = places.findIndex((place, i) => place <= (i ? places[i - 1]! : -1)), sent = gap < 0 ? unsent.length : gap;
  // A FAIL newer than the state comes from a run that could not save. The state knows nothing of it, so whatever that row
  // is now is told; else an alarm that was seen would never end. One dated after now proves nothing: the clock was set back.
  // With a waiting line on that row in its place or behind it, or still to come, the state does know: that line is its own.
  const names = (line: string, id: string) => line.split(/[^\w.-]+/).includes(id);
  const known = (id: string, place: number) => unsent.some((line, i) => names(line, id) && (i >= sent || places[i]! >= place));
  posted.forEach((l, place) => {
    if (l.word !== 'FAIL' || !(l.at > Date.parse(String(updated_at))) || l.at > now.getTime()) return;
    for (const { id, reportOnly } of rows) if (!reportOnly && names(l.line, id) && !known(id, place)) previous[id] = 'unknown';
  });
  const { lines, state, waiting = {}, reports, ...memory } = plan(results, previous, now, failedBefore, { causes, unreadable });
  const save = (unsent: string[], updated_at: unknown = now.toISOString()) => {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(`${statePath}.tmp`, JSON.stringify({ version: 3, updated_at, rows: state, waiting, ...memory, ...(unsent.length ? { unsent } : {}) }, null, 2) + '\n', { mode: 0o600 });
    renameSync(`${statePath}.tmp`, statePath);
  };
  // The new state is saved with its lines before they are appended, and without them after. A run that finds lines there
  // was preceded by one that was killed or could not append: it posts those the outbox does not have yet.
  const pending = unsent.slice(sent);
  let due = [...pending, ...note, ...lines], held: string[] = [];
  // The time stays while the outbox cannot be read: it may have an alarm of a run that could not save, still to be found.
  // Not a time after now, from before the clock was set back: the next such alarm would be older than that.
  const since = blocked && Date.parse(String(updated_at)) < now.getTime() ? updated_at : undefined;
  try { save(due, since); } catch (e) {
    // A state that cannot be saved must not silence an alarm: it is posted, and the save below reports the error. But a
    // "cleared" waits: the state still says 'fail', so after it the row's next failure would be no news. The pending lines
    // go out, because the state they belong to is saved.
    held = lines.filter(line => OWN.exec(line)?.[2] !== 'FAIL');
    // A damaged file that cannot be replaced is found again by every run, so the note is made once a day. One that was
    // moved aside goes back: without it the next run would be a first one, and no open alarm would ever end.
    const noted = posted.some(l => !l.word && Math.abs(now.getTime() - l.at) < 24 * 60 * 60_000);
    due = [...pending, ...(noted ? [] : note), ...lines.filter(line => !held.includes(line))];
    if (note.length && !existsSync(statePath)) try { renameSync(`${statePath}.damaged`, statePath); } catch { /* None was kept. */ }
    if ((blocked && unsent.length) || !due.length) throw e;
  }
  // Which of the waiting lines are there cannot be told, so they go on waiting, with this run's behind them.
  if (blocked && unsent.length) throw blocked.error;
  if (due.length) {
    appendFileSync(outbox, due.map(line => `\n${line}\n`).join(''));
    save(held, since);
  }
  console.log(JSON.stringify({ at: now.toISOString(), posted: due.length, fail: Object.keys(state).filter(id => state[id] !== 'pass'), ...(reports ? { say: reports } : {}) }));
}

if (import.meta.main) {
  try { main(); } catch (e) { console.error((e as Error).message); process.exitCode = 1; }
}
