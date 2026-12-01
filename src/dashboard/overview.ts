// The top band of the Tokenlayer page: what is left on each Claude account, when it runs out at the current
// pace, what its reset changes, how many agents each Mac is running, and where the week's tokens went.
// Pure derivations and SQL only; server.ts does the I/O. Every number carries the time it was read.
import { israelClock } from "./israel-time";
import { modelTokenNumbers, modelTokenSums, type ModelTokenFields } from "./model-tokens";

const MIN = 60_000, HOUR = 3_600_000;
/** Freshness thresholds, stated on the page beside each band. */
export const LIMITS = {
  /** A hub quota reading older than this is called out of date (it only refreshes when a request uses the account). */
  quotaStaleMin: 10,
  /** The pace is a straight line through the hub's readings in this window (src/usage/projection.ts's method). */
  paceWindowMin: 180,
  /** Fewer minutes of readings than this give no pace. */
  paceMinSpanMin: 15,
  /** Each Mac's shipper writes a heartbeat at least once a minute; older than this means its data stopped arriving. */
  heartbeatStaleMin: 3,
  /** "Running now" = a session wrote to its log within this many minutes. */
  runningMin: 5,
  /** The newest hub request older than this marks the spend table out of date. */
  spendStaleMin: 15,
  /** Spend context begins this many days before the IST week; older context is unavailable. */
  spendContextLookbackDays: 2,
  /** Heartbeats outside this lookback are treated as missing, with unknown age. */
  heartbeatLookbackDays: 1,
} as const;
export const PACE_WINDOW = `straight line through the last ${LIMITS.paceWindowMin} min of hub readings`;
export const MACS = [{ mac: "m1", name: "M1" }, { mac: "m4", name: "M4" }] as const;

export function toMs(value: unknown): number {
  if (value === null || value === undefined || value === "") return NaN;
  if (typeof value === "number") return value > 1e11 ? value : value * 1000;
  const text = String(value);
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text) * 1000;
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(text) ? text.replace(" ", "T") : text.replace(" ", "T") + "Z");
}
const iso = (ms: number) => (Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null);
const clock = (ms: number) => (Number.isFinite(ms) ? israelClock(new Date(ms)) : "an unknown time");
const round1 = (n: number) => Math.round(n * 10) / 10;

/** "3 min", "5 h 10 min", "2 d 19 h". */
export function duration(ms: number) {
  const m = Math.max(0, Math.round(ms / MIN));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), rest = m % 60;
  if (h < 48) return rest && h < 10 ? `${h} h ${rest} min` : `${h} h`;
  const d = Math.floor(h / 24), hr = h % 24;
  return hr ? `${d} d ${hr} h` : `${d} d`;
}
/** "just now", "4 min ago", "2 h ago". */
export function ago(ms: number) {
  return ms < MIN ? "just now" : duration(ms) + " ago";
}

const WEBMAIL = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "icloud.com",
  "me.com", "yahoo.com", "proton.me", "protonmail.com"]);
/** The short name the page shows for an account: its own domain, or the mailbox name on a webmail domain. */
export function shortLabel(email?: string | null) {
  if (!email) return "unnamed account";
  const at = email.lastIndexOf("@");
  if (at < 0) return email;
  const local = email.slice(0, at), domain = email.slice(at + 1).toLowerCase();
  return WEBMAIL.has(domain) ? local : domain;
}
export function labeller(emails: (string | undefined)[]) {
  const short = emails.map(shortLabel);
  const dup = (s: string) => short.filter(x => x === s).length > 1;
  return (email?: string) => {
    const i = emails.indexOf(email);
    if (i < 0) return shortLabel(email);
    return dup(short[i]!) ? `${short[i]} (${i + 1})` : short[i]!;
  };
}

export type Quota = { utilization: number | null; status: string; reset: unknown; observed_at: string | null };
export type Meter = {
  /** fresh: recent; held: no relevant hub requests since an older reading; stale: unproven; reset-since: its reset passed after the reading; none. */
  state: "fresh" | "held" | "stale" | "reset-since" | "none";
  pct: number | null;
  status: string;
  reset_at: string | null;
  observed_at: string | null;
  age_s: number | null;
  words: string;
};
export function meter(q: Quota, now: number, proof?: { requests: number | null; model: "Fable" | "Claude" }): Meter {
  const reset = toMs(q.reset), observed = toMs(q.observed_at);
  const age = Number.isFinite(observed) ? Math.max(0, now - observed) : null;
  const base = { status: q.status, reset_at: iso(reset), observed_at: iso(observed),
    age_s: age === null ? null : Math.round(age / 1000) };
  if (q.utilization === null || !Number.isFinite(q.utilization) || q.utilization < 0 || q.utilization > 1 || age === null || observed > now)
    return { ...base, state: "none", pct: null, words: "No reading yet" };
  // The 29 Nov board showed a capped reading as 100% after the reset had already refilled the account.
  if (Number.isFinite(reset) && reset <= now)
    return { ...base, state: "reset-since", pct: null,
      words: `No reading since its reset at ${clock(reset)}; the next request through it will show the new level` };
  const stale = age > LIMITS.quotaStaleMin * MIN;
  if (stale && proof?.requests === 0 && reset > now)
    return { ...base, state: "held", pct: round1(q.utilization * 100),
      words: `Unchanged since ${clock(observed)}: no ${proof.model} request has gone through tokenlayer to this account since then` };
  return { ...base, state: stale ? "stale" : "fresh", pct: round1(q.utilization * 100),
    words: stale ? `Last read ${ago(age)}. It may be out of date`
      : `Read ${ago(age)}` };
}

/** One bounded aggregate for all stale meters. The caller only trusts covered readings; failed queries are unknown. */
export const REQUEST_LOOKBACK_MS = 8 * 24 * HOUR;
export type MeterRequestCutoff = { credential: string; weekly: number; fable: number };
export function meterRequestsSQL(cutoffs: MeterRequestCutoff[], now: number): string | null {
  if (!cutoffs.length) return null;
  if (!Number.isSafeInteger(now) || cutoffs.some(c => !/^[a-f0-9]{16}$/.test(c.credential) ||
    !Number.isSafeInteger(c.weekly) || !Number.isSafeInteger(c.fable))) throw Error("Invalid meter cutoff");
  const tuples = cutoffs.map(c => `('${c.credential}', ${c.weekly}, ${c.fable})`).join(",");
  return `SELECT credential,
 countIf(toUnixTimestamp64Milli(ts) > cutoff.2) AS weekly_requests,
 countIf(toUnixTimestamp64Milli(ts) > cutoff.3 AND startsWith(model, 'claude-fable-')) AS fable_requests
 FROM tokenlayer.proxy_usage
 INNER JOIN (SELECT arrayJoin([${tuples}]) AS cutoff, cutoff.1 AS credential) AS readings USING credential
 WHERE ts >= fromUnixTimestamp64Milli(${now - REQUEST_LOOKBACK_MS})
 AND ts <= fromUnixTimestamp64Milli(${now}) AND provider = 'claude'
 GROUP BY credential SETTINGS max_execution_time=5`;
}

export type Sample = { at: number; pct: number; reset: number };
export type Pace = {
  window: string; readings: number; span_min: number;
  per_hour: number | null; empty_at: string | null; words: string;
};
/** Same rule as src/usage/projection.ts: a straight line over the chosen window, restarted after a reset or a drop. */
export function pace(samples: Sample[], m: Meter, now: number, windowHours = 3): Pace {
  const windowMin = windowHours * 60;
  const from = now - windowMin * MIN;
  const s = samples.filter(x => x.at >= from && x.at <= now && Number.isFinite(x.pct));
  const observed = toMs(m.observed_at), reset = toMs(m.reset_at);
  if (m.pct !== null && observed <= now && observed >= from && !s.some(x => x.at === observed))
    s.push({ at: observed, pct: m.pct, reset });
  s.sort((a, b) => a.at - b.at);
  // Overlapping requests interleave readings either side of a 1% tick (13, 14, 13, 14), so a one-point dip is
  // header noise. Restart only on a reset change or a drop of two points or more below this line's high.
  let start = 0, high = s[0]?.pct ?? 0;
  for (let i = 1; i < s.length; i++) {
    if (s[i]!.reset !== s[i - 1]!.reset || s[i]!.pct <= high - 2) { start = i; high = s[i]!.pct; }
    else high = Math.max(high, s[i]!.pct);
  }
  const first = s[start], last = s.at(-1);
  const span = first && last ? last.at - first.at : 0;
  const base = { window: `straight line through the last ${windowMin} min of hub readings`, readings: s.length - start, span_min: Math.round(span / MIN) };
  if (m.state === "none" || m.state === "reset-since")
    return { ...base, per_hour: null, empty_at: null, words: "No pace: no reading in this cycle yet" };
  if (span < LIMITS.paceMinSpanMin * MIN)
    return { ...base, per_hour: null, empty_at: null, words:
      `Not enough readings in the last ${windowMin} min to tell the pace ` +
      `(needs ${LIMITS.paceMinSpanMin} min, has ${base.span_min} min)` };
  const perHour = (last!.pct - first!.pct) / (span / HOUR);
  if (perHour <= 0)
    return { ...base, per_hour: 0, empty_at: null, words: `Flat over the last ${base.span_min} min` };
  const empty = last!.at === observed ? observed + (Math.max(0, 100 - m.pct!) / perHour) * HOUR : NaN;
  return { ...base, per_hour: round1(perHour), empty_at: iso(empty),
    words: `Using ${round1(perHour)}% an hour over the last ${base.span_min} min (${base.readings} readings)` };
}

export type Outlook = {
  kind: "runs-out" | "lasts" | "out" | "reset-since" | "unknown";
  words: string;
  /** Percent used when the reset arrives, at this pace (only when it lasts). */
  at_reset_pct: number | null;
};
export function outlook(m: Meter, p: Pace, now: number): Outlook {
  const reset = toMs(m.reset_at), empty = toMs(p.empty_at);
  if (m.state === "none") return { kind: "unknown", words: m.words, at_reset_pct: null };
  if (m.state === "reset-since") return { kind: "reset-since", words: m.words, at_reset_pct: null };
  if (m.pct! >= 100 || m.status === "rejected")
    return { kind: "out", words: `Used up. It comes back at its reset, ${clock(reset)}`, at_reset_pct: null };
  if (p.per_hour === null)
    return { kind: "unknown", words: `Resets ${clock(reset)}; pace unknown`, at_reset_pct: null };
  if (Number.isFinite(empty) && (!Number.isFinite(reset) || empty < reset))
    return { kind: "runs-out", at_reset_pct: null, words: `Runs out ${clock(empty)} at this pace` +
      (Number.isFinite(reset) ? `, ${duration(reset - empty)} before its reset (${clock(reset)})` : "") };
  if (!Number.isFinite(reset) || (p.per_hour > 0 && !Number.isFinite(empty)))
    return { kind: "unknown", words: "Reset or matching latest reading unavailable", at_reset_pct: null };
  const atReset = resetGain(m, p, now).pct;
  return { kind: "lasts", at_reset_pct: atReset,
    words: `Lasts until its reset (${clock(reset)}) at this pace, about ${atReset}% used by then` };
}

/** Keep the last observation at each timestamp, including resets within a minute. */
export function paceSQL(hours = 3) {
  // 24 h is never a page window; it backs the chart tooltip's second pace.
  if (![1, 3, 6, 24].includes(hours)) throw Error("Invalid burn window");
  return `SELECT credential, w.1 AS window, toUnixTimestamp64Milli(ts) AS at,
 argMax(toFloat64OrNull(ratelimit[w.2]), ingested_at) AS u,
 argMax(ratelimit[w.3], ingested_at) AS reset
 FROM tokenlayer.proxy_usage
 ARRAY JOIN [('weekly', 'anthropic-ratelimit-unified-7d-utilization', 'anthropic-ratelimit-unified-7d-reset'),
 ('fable', 'anthropic-ratelimit-unified-7d_oi-utilization', 'anthropic-ratelimit-unified-7d_oi-reset')] AS w
 WHERE ts >= now64(3) - INTERVAL ${hours} HOUR AND ts <= now64(3)
 AND provider = 'claude' AND mapContains(ratelimit, w.2)
 GROUP BY credential, window, ts ORDER BY credential, window, at
 SETTINGS max_execution_time=5`;
}

/** Hour-end readings, grouped by reset so a reset within an hour is retained. `fu` is the Fable meter, null in an hour without one. */
export const historySQL = `SELECT credential, toUnixTimestamp(toStartOfHour(ts)) * 1000 AS hour,
 ratelimit['anthropic-ratelimit-unified-7d-reset'] AS reset,
 argMax(toFloat64OrNull(ratelimit['anthropic-ratelimit-unified-7d-utilization']), tuple(ts, ingested_at)) AS u,
 argMaxIf(toFloat64OrNull(ratelimit['anthropic-ratelimit-unified-7d_oi-utilization']), tuple(ts, ingested_at),
 mapContains(ratelimit, 'anthropic-ratelimit-unified-7d_oi-utilization')) AS fu,
 toUnixTimestamp64Milli(max(ts)) AS read_at
 FROM tokenlayer.proxy_usage
 WHERE ts >= now64(3) - INTERVAL 8 DAY AND ts <= now64(3) AND provider = 'claude'
 AND mapContains(ratelimit, 'anthropic-ratelimit-unified-7d-utilization')
 GROUP BY credential, hour, reset ORDER BY credential, hour, read_at
 SETTINGS max_execution_time=5`;
export function history(rows: {credential: string; hour: unknown; reset: unknown; u: unknown; fu?: unknown; read_at: unknown}[]) {
  const previous = new Map<string, string | null>();
  return rows.map(r => {
    const reset = iso(toMs(r.reset));
    const changed = previous.has(r.credential) && previous.get(r.credential) !== reset;
    previous.set(r.credential, reset);
    return { credential: r.credential, hour: iso(Number(r.hour)), read_at: iso(Number(r.read_at)),
      pct: r.u === null ? null : round1(Number(r.u) * 100),
      fable_pct: r.fu === null || r.fu === undefined || r.fu === "" ? null : round1(Number(r.fu) * 100),
      reset_at: reset, reset_point: changed };
  });
}
export function resetGain(m: Meter, p: Pace, now: number) {
  const reset = toMs(m.reset_at);
  return { at: m.reset_at, pct: m.pct === null || !Number.isFinite(reset) || reset <= now ? null
    : round1(Math.min(100, m.pct + (p.per_hour ?? 0) * Math.max(0, reset - toMs(m.observed_at)) / HOUR)),
    projected: p.per_hour !== null };
}

export function samplesFrom(rows: { credential: string; window: string; at: unknown; u: unknown; reset: unknown }[],
  credential: string, window: "weekly" | "fable"): Sample[] {
  return rows.filter(r => r.credential === credential && r.window === window && r.u !== null)
    .map(r => ({ at: Number(r.at), pct: Number(r.u) * 100, reset: toMs(r.reset) }))
    .filter(x => Number.isFinite(x.at) && Number.isFinite(x.pct) && x.pct >= 0 && x.pct <= 100);
}

// Agents per Mac. A session counts as an agent; ClickHouse's own clock (now64) is the reference.
export const agentsNowSQL = `SELECT machine,
 uniqExactIf(session_id, ts >= now64(3) - INTERVAL ${LIMITS.runningMin} MINUTE) AS running_now,
 uniqExactIf(session_id, ts >= now64(3) - INTERVAL 1 HOUR) AS last_hour,
 uniqExact(session_id) AS last_day, max(ts) AS last_event
 FROM tokenlayer.session_events
 WHERE ts >= now64(3) - INTERVAL 1 DAY AND ts <= now64(3) AND session_id != '' AND machine IN ('m1', 'm4')
 GROUP BY machine
 SETTINGS max_execution_time=5`;
export const agentsHourlySQL = `SELECT machine, toUnixTimestamp(toStartOfHour(ts)) AS hour, uniqExact(session_id) AS agents
 FROM tokenlayer.session_events
 WHERE ts >= toStartOfHour(now64(3)) - INTERVAL 167 HOUR AND ts <= now64(3) AND session_id != '' AND machine IN ('m1', 'm4')
 GROUP BY machine, hour ORDER BY machine, hour
 SETTINGS max_execution_time=10`;
export const heartbeatSQL = `SELECT machine, toUnixTimestamp64Milli(max(ingested_at)) AS last_beat,
 argMax(result, ingested_at) AS result, argMax(error_class, ingested_at) AS error_class,
 toUnixTimestamp64Milli(now64(3)) AS now
 FROM tokenlayer.ship_heartbeat
 WHERE ingested_at >= now64(3) - INTERVAL ${LIMITS.heartbeatLookbackDays} DAY AND ingested_at <= now64(3)
 GROUP BY machine
 SETTINGS max_execution_time=5`;
export const clockSQL = `SELECT toUnixTimestamp64Milli(now64(3)) AS now`;

export type MacView = {
  mac: string; name: string; running_now: number; last_hour: number; last_day: number; last_event: string | null;
  heartbeat_age_s: number | null; heartbeat_result: string | null; stale: boolean; words: string;
  hours: number[]; hours_start: string; peak: number;
};
export function agents(o: {
  now: number;
  current: { machine: string; running_now: unknown; last_hour: unknown; last_day?: unknown; last_event: unknown }[];
  beats: { machine: string; last_beat: unknown; result: unknown; error_class: unknown }[];
  hourly: { machine: string; hour: unknown; agents: unknown }[];
}): MacView[] {
  const start = Math.floor(o.now / HOUR) * HOUR - 167 * HOUR;
  return MACS.map(({ mac, name }) => {
    const c = o.current.find(r => r.machine === mac), beat = o.beats.find(r => r.machine === mac);
    const beatAt = Number(beat?.last_beat ?? NaN);
    const age = Number.isFinite(beatAt) ? Math.max(0, o.now - beatAt) : null;
    const stale = age === null || age > LIMITS.heartbeatStaleMin * MIN;
    const failing = beat?.result === "error";
    const hours = Array.from({ length: 168 }, () => 0);
    for (const r of o.hourly)
      if (r.machine === mac) {
        const i = Math.round((Number(r.hour) * 1000 - start) / HOUR);
        if (i >= 0 && i < 168) hours[i] = Number(r.agents);
      }
    // Plain words: the "sender" is the program on each Mac that reports its sessions. Beats are looked up over
    // LIMITS.heartbeatLookbackDays, so "no beat" means none in that span, not provably never.
    // Sessions can keep arriving from a Mac whose sender sends no status beat (the M1 on 30 Nov): say that, not "may be low".
    const lastEvent = toMs(c?.last_event);
    const eventAge = Number.isFinite(lastEvent) ? Math.max(0, o.now - lastEvent) : null;
    const span = LIMITS.heartbeatLookbackDays === 1 ? "day" : LIMITS.heartbeatLookbackDays + " days";
    const words = age === null
      ? eventAge !== null && eventAge <= LIMITS.heartbeatStaleMin * MIN
        ? `The ${name}'s sender sent no status check in the last ${span}, but its sessions are arriving (newest ${ago(eventAge)})`
        : `The ${name}'s sender hasn't reported in the last ${span}; these counts may be low`
      : stale
        ? `The ${name}'s sender hasn't reported since ${clock(beatAt)} (asleep, offline or stopped); these counts may be low`
        : failing
          ? `The ${name}'s sender is running but its last report failed (${String(beat?.error_class || "unknown error")}); these counts may be low`
          : `The ${name}'s sender reported ${ago(age)}`;
    return {
      mac, name,
      running_now: Number(c?.running_now ?? 0), last_hour: Number(c?.last_hour ?? 0), last_day: Number(c?.last_day ?? 0),
      last_event: iso(toMs(c?.last_event)),
      heartbeat_age_s: age === null ? null : Math.round(age / 1000),
      heartbeat_result: beat ? String(beat.result) : null,
      stale: stale || failing, words, hours, hours_start: new Date(start).toISOString(),
      peak: Math.max(0, ...hours),
    };
  });
}

/**
 * Tokens per shipper-normalized project in the current IST week. Each request belongs to the folder its session was in at the
 * time of that request.
 */
// ISO week begins Monday at midnight in Asia/Jerusalem, including DST transitions.
export const spendContextBound = `ts >= toDateTime64(toStartOfWeek(now64(3), 1, 'Asia/Jerusalem'), 3, 'Asia/Jerusalem') - INTERVAL ${LIMITS.spendContextLookbackDays} DAY`;
export const spendSQL = `WITH req AS (
 SELECT session_id, ts, total_tokens, model FROM tokenlayer.proxy_usage FINAL
 WHERE ts >= toDateTime64(toStartOfWeek(now64(3), 1, 'Asia/Jerusalem'), 3, 'Asia/Jerusalem') AND ts <= now64(3)
 ), moves AS (
 -- Do not bucket by minute: X → Y → X can happen within the same minute.
 -- Bounded context includes the two days before this week. Shipper project rolls worktrees into their repo.
 SELECT session_id, ts AS at,
 argMax(if(project != '', project, '(other)'), tuple(ingested_at, byte_offset, content_hash)) AS folder
 FROM tokenlayer.session_events
 WHERE ${spendContextBound} AND ts <= now64(3) AND session_id != '' AND (cwd != '' OR project != '')
 AND session_id IN (SELECT session_id FROM req WHERE session_id != '')
 GROUP BY session_id, ts ORDER BY session_id, at
 ), earliest AS (
 SELECT session_id, argMin(folder, at) AS folder FROM moves GROUP BY session_id
 ) SELECT multiIf(r.session_id = '', '(no session id)', m.folder != '', m.folder,
 e.folder != '', e.folder, '(no folder recorded)') AS project,
 count() AS requests, sum(r.total_tokens) AS tokens,
 sumIf(r.total_tokens, startsWith(r.model, 'claude-fable-')) AS fable_tokens,
 ${modelTokenSums("r.model", "r.total_tokens")},
 toUnixTimestamp64Milli(max(r.ts)) AS newest
 FROM req r
 ASOF LEFT JOIN (SELECT * FROM moves ORDER BY session_id, at) m ON r.session_id = m.session_id AND r.ts >= m.at
 LEFT JOIN earliest e ON r.session_id = e.session_id
 GROUP BY project ORDER BY tokens DESC
 SETTINGS max_execution_time=5`;

export type SpendRow = { project: string; requests: number; tokens: number; fable_tokens: number } & ModelTokenFields<number>;
type SpendQueryRow = { project: string; requests: unknown; tokens: unknown; fable_tokens: unknown; newest: unknown } & ModelTokenFields<unknown>;
export function spend(rows: SpendQueryRow[], now: number) {
  const list: SpendRow[] = rows.map(r => ({ project: r.project, requests: Number(r.requests),
    tokens: Number(r.tokens), fable_tokens: Number(r.fable_tokens), ...modelTokenNumbers(r) }));
  const newest = Math.max(...rows.map(r => Number(r.newest)).filter(Number.isFinite), -Infinity);
  const age = Number.isFinite(newest) ? Math.max(0, now - newest) : null;
  const total = list.reduce((n, r) => n + r.tokens, 0);
  return {
    window: "current ISO week (Asia/Jerusalem)",
    total,
    rows: list,
    newest_request_at: iso(newest),
    stale: age === null || age > LIMITS.spendStaleMin * MIN,
    words: age === null ? "No requests recorded this week"
      : age > LIMITS.spendStaleMin * MIN ? `Newest request ${ago(age)}: request records may have stopped arriving`
        : `Newest request ${ago(age)}`,
  };
}
