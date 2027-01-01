import { claudeReading } from "../usage/claude-meter";
// The top band of the Tokenlayer page: what is left on each Claude account, when it runs out at the current
// pace, what its reset changes, how many agents each Mac is running, and where the week's tokens went.
// Pure derivations and SQL only; server.ts does the I/O. Every number carries the time it was read.
import { israelClock } from "./israel-time";
import { modelTokenNumbers, modelTokenSums, type ModelTokenFields } from "./model-tokens";
import { FOLDERS_READY_SQL } from "../lib/session-folders";
import { SESSION_RETENTION_DAYS } from "../lib/session-retention";
import { displayProject } from "../usage-daily/project";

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
  // Whatever is written there, no name holds an "@".
  const [local = "", domain] = (email ?? "").split("@");
  const short = domain === undefined || WEBMAIL.has(domain.toLowerCase()) ? local : domain.toLowerCase();
  return short || "unnamed account";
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
  /** fresh: recent; held: no relevant hub requests since an older reading; stale: unproven; inferred-full: reset passed; none: unread. */
  state: "fresh" | "held" | "stale" | "inferred-full" | "none";
  basis?: "measured" | "inferred" | null;
  inferred_from?: string | null;
  inferred_at?: string | null;
  source?: string;
  pct: number | null;
  status: string;
  reset_at: string | null;
  observed_at: string | null;
  age_s: number | null;
  words: string;
};
export function meter(q: Quota, now: number, proof?: { requests: number | null; model: "Fable" | "Claude" }, recovery?: unknown): Meter {
  const selected = claudeReading({utilization:q.utilization, status:q.status, reset:toMs(q.reset), observedAt:toMs(q.observed_at)}, recovery, now);
  q = {utilization:selected.utilization, status:selected.status, reset:selected.reset, observed_at:iso(selected.observedAt!)};
  const reset = toMs(q.reset), observed = toMs(q.observed_at);
  const age = Number.isFinite(observed) ? Math.max(0, now - observed) : null;
  const base = { source:selected.source, inferred_at:selected.basis === "inferred" ? iso(now) : null, basis: selected.basis, inferred_from: iso(selected.inferred_from!), status: q.status, reset_at: iso(reset), observed_at: iso(observed),
    age_s: age === null ? null : Math.round(age / 1000) };
  if (q.utilization === null || !Number.isFinite(q.utilization) || q.utilization < 0 || q.utilization > 1 || age === null || observed > now)
    return { ...base, state: "none", pct: null, words: "No reading yet" };
  if (selected.basis === "inferred")
    return { ...base, state: "inferred-full", pct: 0,
      words: `Full · inferred from its reset at ${clock(selected.inferred_from!)}` };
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
 FROM tokenlayer.proxy_usage FINAL
 INNER JOIN (SELECT arrayJoin([${tuples}]) AS cutoff, cutoff.1 AS credential) AS readings USING credential
 WHERE ts >= fromUnixTimestamp64Milli(${now - REQUEST_LOOKBACK_MS})
 AND ts <= fromUnixTimestamp64Milli(${now}) AND provider = 'claude'
 GROUP BY credential SETTINGS max_execution_time=5`;
}

/** `n`: how many readings this sample stands for (a run of equal readings sent as its ends); 1 when absent. */
export type Sample = { at: number; pct: number; reset: number; n?: number };
export type Pace = {
  window: string; readings: number; span_min: number;
  per_hour: number | null; empty_at: string | null; words: string;
  /** The lookback asked for. `span_min` is how much of it the line really stands on. */
  lookback_hours: number;
  /** The line's first reading, and why it starts after the lookback's start: a reset, a drop, or null (readings start there). */
  since: string | null; cut: "reset" | "drop" | null;
  /** The earliest reading on record inside the lookback, whichever cycle it belongs to. */
  data_from: string | null;
};
/** The most rows a 7 d pace read may return (two per run of identical readings); more is a failed read. */
export const PACE_ROW_BOUND = 200_000;
/** A pace read's rows, or a thrown error when a bounded read hit its bound: a cut-off week is never used as a week. */
export function paceRowsWithin<T>(rows: T[], hours: number): T[] {
  if (hours > 24 && rows.length > PACE_ROW_BOUND) throw Error("Pace history exceeded its bound");
  return rows;
}
/** The lookbacks the page offers for the recent pace, in hours. Anything else is refused, never rounded to one. */
export const PACE_LOOKBACKS = { "1h": 1, "3h": 3, "6h": 6, "24h": 24, "7d": 168 } as const;
export type PaceLookback = keyof typeof PACE_LOOKBACKS;
export const lookbackKey = (hours: number) =>
  (Object.entries(PACE_LOOKBACKS).find(([, h]) => h === hours)?.[0] ?? `${hours}h`) as PaceLookback;
/** "60 min" up to 6 h (the page's original words), then "24 h" and "7 days". */
const lookbackWords = (hours: number) => hours <= 6 ? `${hours * 60} min` : hours % 24 === 0 && hours > 24 ? `${hours / 24} days` : `${hours} h`;
export const paceWindowWords = (hours: number) => `straight line through the last ${lookbackWords(hours)} of hub readings`;
/** Same rule as src/usage/projection.ts: a straight line over the chosen window, restarted after a reset or a drop. */
export function pace(samples: Sample[], m: Meter, now: number, windowHours = 3): Pace {
  if (m.state === "inferred-full") return {window:paceWindowWords(windowHours), readings:0, span_min:0,
    lookback_hours:windowHours, since:m.inferred_from ?? null, cut:"reset", data_from:null,
    per_hour:null, empty_at:null, words:"No pace yet: full inferred from reset; needs readings in this cycle"};
  const from = now - windowHours * HOUR;
  const s = samples.filter(x => x.at >= from && x.at <= now && Number.isFinite(x.pct));
  const observed = toMs(m.observed_at), reset = toMs(m.reset_at);
  // A 7 d read splits its runs at each live reading's own timestamp (paceSQL's marks), so a stored reading at that
  // moment is always a row here: the live reading is added only when no reading was stored at its timestamp.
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
  // Restarted inside the lookback: say where from, so a week's pace is never a shorter cycle's under a longer name.
  const cut = start === 0 ? null : s[start]!.reset !== s[start - 1]!.reset ? "reset" as const : "drop" as const;
  const readings = s.slice(start).reduce((a, x) => a + (x.n ?? 1), 0);
  const base = { window: paceWindowWords(windowHours), readings, span_min: Math.round(span / MIN),
    lookback_hours: windowHours, since: first ? iso(first.at) : null, cut, data_from: s[0] ? iso(s[0].at) : null };
  if (m.state === "none")
    return { ...base, per_hour: null, empty_at: null, words: "No pace: no reading in this cycle yet" };
  if (span < LIMITS.paceMinSpanMin * MIN)
    return { ...base, per_hour: null, empty_at: null, words:
      `Not enough readings in the last ${lookbackWords(windowHours)} to tell the pace ` +
      `(needs ${LIMITS.paceMinSpanMin} min, has ${base.span_min} min)` };
  const perHour = (last!.pct - first!.pct) / (span / HOUR);
  const over = base.span_min < 120 ? `${base.span_min} min` : duration(span);
  const why = cut === "reset" ? ", since its reset" : cut === "drop" ? ", since its level dropped" : "";
  if (perHour <= 0)
    return { ...base, per_hour: 0, empty_at: null, words: `Flat over the last ${over}${why}` };
  const empty = last!.at === observed ? observed + (Math.max(0, 100 - m.pct!) / perHour) * HOUR : NaN;
  return { ...base, per_hour: round1(perHour), empty_at: iso(empty),
    words: `Using ${round1(perHour)}% an hour over the last ${over}${why} (${base.readings} readings)` };
}

export type Outlook = {
  kind: "full" | "runs-out" | "lasts" | "out" | "unknown";
  words: string;
  /** Percent used when the reset arrives, at this pace (only when it lasts). */
  at_reset_pct: number | null;
};
export function outlook(m: Meter, p: Pace, now: number): Outlook {
  const reset = toMs(m.reset_at), empty = toMs(p.empty_at);
  if (m.state === "inferred-full") return { kind:"full", words:`Full; resets ${clock(reset)} (inferred)`, at_reset_pct:null };
  if (m.state === "none") return { kind: "unknown", words: m.words, at_reset_pct: null };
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

/** A live reading's timestamp per meter, so the 7 d read can say whether a reading was stored at that moment. */
export type PaceMark = { credential: string; weekly: number | null; fable: number | null };
/** Keep the last observation at each timestamp, including resets within a minute. */
export function paceSQL(hours = 3, marks: PaceMark[] = []) {
  // 24 h also backs the chart tooltip's second pace.
  if (!(Object.values(PACE_LOOKBACKS) as number[]).includes(hours)) throw Error("Invalid burn window");
  const meters = `FROM tokenlayer.proxy_usage
 ARRAY JOIN [('weekly', 'anthropic-ratelimit-unified-7d-utilization', 'anthropic-ratelimit-unified-7d-reset'),
 ('fable', 'anthropic-ratelimit-unified-7d_oi-utilization', 'anthropic-ratelimit-unified-7d_oi-reset')] AS w
 WHERE ts >= now64(3) - INTERVAL ${hours} HOUR AND ts <= now64(3)
 AND provider = 'claude' AND mapContains(ratelimit, w.2)`;
  // A week of every request is too many rows to send, and sampling by time would hide a drop that restarts the line.
  // Instead each run of identical consecutive readings (same level, same reset) is sent as its first and last reading,
  // the last carrying how many it stands for (`n`). pace() restarts only where a reading differs from the one before it,
  // so the runs' ends give exactly the rate, restart, span and reading count of every reading. Only readings pace() can
  // use (a level from 0 to 100%) take part. More than PACE_ROW_BOUND rows is an error, never a shorter week.
  // A run is also split around each live reading's timestamp (`marks`): a stored reading at that moment is sent as its
  // own row, so pace() knows exactly whether the live reading is already stored, never guessing it from a run's ends.
  if (hours > 24) {
    if (marks.some(c => !/^[a-f0-9]{16}$/.test(c.credential) || [c.weekly, c.fable].some(at => at !== null && !Number.isSafeInteger(at))))
      throw Error("Invalid pace mark");
    const tuples = marks.flatMap(c => (["weekly", "fable"] as const).filter(w => c[w] !== null)
      .map(w => `('${c.credential}', '${w}', toInt64(${c[w]}))`));
    const mark = tuples.length ? `has([${tuples.join(", ")}], (credential, meter, toUnixTimestamp64Milli(ts)))` : "0";
    return `SELECT credential, meter AS window, toUnixTimestamp64Milli(p.1) AS at, u, reset, p.2 AS n
 FROM (SELECT credential, meter, run, any(u) AS u, any(reset) AS reset, min(ts) AS first, max(ts) AS last, count() AS c
 FROM (SELECT credential, meter, ts, u, reset,
 sum(head) OVER (PARTITION BY credential, meter ORDER BY ts ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS run
 FROM (SELECT credential, meter, ts, u, reset,
 toUInt64(row_number() OVER s = 1 OR u != lagInFrame(u) OVER s OR reset != lagInFrame(reset) OVER s
 OR mark = 1 OR lagInFrame(mark) OVER s = 1) AS head
 FROM (SELECT credential, meter, ts, assumeNotNull(v) AS u, reset, toUInt8(${mark}) AS mark
 FROM (SELECT credential, w.1 AS meter, ts, argMax(toFloat64OrNull(ratelimit[w.2]), ingested_at) AS v,
 argMax(ratelimit[w.3], ingested_at) AS reset
 ${meters}
 GROUP BY credential, meter, ts)
 WHERE v IS NOT NULL AND v >= 0 AND v <= 1)
 WINDOW s AS (PARTITION BY credential, meter ORDER BY ts ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)))
 GROUP BY credential, meter, run)
 ARRAY JOIN if(c = 1, [(first, toUInt64(1))], [(first, toUInt64(1)), (last, toUInt64(c - 1))]) AS p
 ORDER BY credential, window, at LIMIT ${PACE_ROW_BOUND + 1}
 SETTINGS max_execution_time=10`;
  }
  return `SELECT credential, w.1 AS window, toUnixTimestamp64Milli(ts) AS at,
 argMax(toFloat64OrNull(ratelimit[w.2]), ingested_at) AS u,
 argMax(ratelimit[w.3], ingested_at) AS reset
 ${meters}
 GROUP BY credential, window, ts ORDER BY credential, window, at
 SETTINGS max_execution_time=5`;
}

/** Hour-end readings, grouped by reset so a reset within an hour is retained. `fu` is the Fable meter, null in an hour without one. */
export const historySQL = `SELECT credential, toUnixTimestamp(toStartOfHour(ts)) * 1000 AS hour, count() AS requests,
 ratelimit['anthropic-ratelimit-unified-7d-reset'] AS reset,
 argMax(toFloat64OrNull(ratelimit['anthropic-ratelimit-unified-7d-utilization']), tuple(ts, ingested_at)) AS u,
 argMaxIf(toFloat64OrNull(ratelimit['anthropic-ratelimit-unified-7d_oi-utilization']), tuple(ts, ingested_at),
 mapContains(ratelimit, 'anthropic-ratelimit-unified-7d_oi-utilization')) AS fu,
 toUnixTimestamp64Milli(max(ts)) AS read_at
 FROM tokenlayer.proxy_usage FINAL
 WHERE ts >= now64(3) - INTERVAL 8 DAY AND ts <= now64(3) AND provider = 'claude'
 GROUP BY credential, hour, reset, isNotNull(toFloat64OrNull(ratelimit['anthropic-ratelimit-unified-7d-utilization']))
 ORDER BY credential, hour, read_at
 SETTINGS max_execution_time=5`;
type HistoryRow = { credential: string; hour: unknown; reset: unknown; u: unknown; fu?: unknown; read_at: unknown; requests?: unknown };
/** A successful sparse count covers every Claude request, even responses without quota headers.
 * Keep those separate in SQL so a later headerless request cannot move a reading's timestamp. */
export function weeklyGaps(rows: HistoryRow[] | null, credential: string, weekly: Meter, now: number) {
  const gaps: { from: number; to: number; idle: boolean }[] = [];
  const reset = toMs(weekly.reset_at);
  if (!rows || !credential || !(reset > now) || weekly.state === "stale" || weekly.state === "none") return gaps;
  const counts = new Map<number, number>(), readings = new Set<number>();
  // read_at is max(ts) for each group, including headerless requests on other accounts.
  // A fresh hub meter alone cannot establish how far the drain has caught up.
  let storedThrough = -Infinity;
  for (const r of rows) {
    const at = Number(r.read_at);
    if (Number.isSafeInteger(at) && at <= now) storedThrough = Math.max(storedThrough, at);
    if (r.credential !== credential) continue;
    const hour = Number(r.hour), n = Number(r.requests);
    if (!Number.isSafeInteger(hour) || !Number.isSafeInteger(n) || n <= 0) return [];
    counts.set(hour, (counts.get(hour) ?? 0) + n);
    if (r.u !== null) readings.add(hour);
  }
  // The hub's latest reading can reach the page before the drain stores it.
  readings.add(Math.floor(toMs(weekly.observed_at) / HOUR) * HOUR);
  const start = reset - 168 * HOUR;
  function append(from: number, to: number, idle: boolean) {
    if (from >= to) return;
    const last = gaps.at(-1);
    if (last && last.to === from && last.idle === idle) last.to = to;
    else gaps.push({ from, to, idle });
  }
  for (let hour = Math.floor(start / HOUR) * HOUR; hour + HOUR <= now; hour += HOUR) {
    if (readings.has(hour)) continue;
    const from = Math.max(start, hour), to = hour + HOUR;
    const idleUntil = counts.has(hour) ? from : Math.max(from, Math.min(to, storedThrough));
    append(from, idleUntil, true);
    append(idleUntil, to, false);
  }
  return gaps;
}
export function history(rows: HistoryRow[]) {
  const previous = new Map<string, string | null>();
  return rows.filter(r => r.u !== null).map(r => {
    const reset = iso(toMs(r.reset));
    const changed = previous.has(r.credential) && previous.get(r.credential) !== reset;
    previous.set(r.credential, reset);
    return { credential: r.credential, hour: iso(Number(r.hour)), read_at: iso(Number(r.read_at)),
      pct: round1(Number(r.u) * 100),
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

export function samplesFrom(rows: { credential: string; window: string; at: unknown; u: unknown; reset: unknown; n?: unknown }[],
  credential: string, window: "weekly" | "fable"): Sample[] {
  return rows.filter(r => r.credential === credential && r.window === window && r.u !== null)
    .map(r => ({ at: Number(r.at), pct: Number(r.u) * 100, reset: toMs(r.reset), ...(r.n === undefined ? {} : { n: Number(r.n) }) }))
    .filter(x => Number.isFinite(x.at) && Number.isFinite(x.pct) && x.pct >= 0 && x.pct <= 100);
}

// ---------- spans: how far back each time view reaches, and its bar ----------
// Bars are Israel-clock buckets: an hour, six hours starting 00/06/12/18, or a day from midnight. ClickHouse buckets the
// rows (toStartOfInterval/toStartOfDay in Asia/Jerusalem); spanBuckets() lists the same bars for the page, which snaps
// each row onto the last bar at or before it, so a clock change can only trim the oldest bar by an hour.
const TZ = "Asia/Jerusalem";
export type SpanSpec = { hours: number; bucketHours: 1 | 6 | 24 };
/** Tokens per hour (Routing). proxy_usage has no TTL; where its records begin is read live (min(ts)). */
export const TOKEN_SPANS = { "48h": { hours: 48, bucketHours: 1 }, "7d": { hours: 168, bucketHours: 6 },
  "30d": { hours: 720, bucketHours: 24 } } as const satisfies Record<string, SpanSpec>;
/** Agents per Mac. session_events keeps 30 days, so 30 d is the reach today; a longer span would read durable daily
 * history (lane C1) through its own entry here, with its own SQL. */
export const AGENT_SPANS = { "7d": { hours: 168, bucketHours: 1 }, "30d": { hours: 720, bucketHours: 6 } } as const satisfies Record<string, SpanSpec>;
/** Spend by project: the current IST week (the default), the one before it, or the last 30 days. */
export const SPEND_SPANS = ["week", "lastweek", "30d"] as const;
export type TokenSpan = keyof typeof TOKEN_SPANS;
export type AgentSpan = keyof typeof AGENT_SPANS;
export type SpendSpan = typeof SPEND_SPANS[number];
export const isSpan = <T extends string>(allowed: readonly T[], value: string): value is T => (allowed as readonly string[]).includes(value);
/** Days session_events keeps (migration 011); said on the page where a span would reach further. */
export const SESSION_KEEP_DAYS = 30;

const ilHour = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
function ilClock(t: number) {
  const p = Object.fromEntries(ilHour.formatToParts(t).map(x => [x.type, Number(x.value)]));
  return { h: p.hour! % 24, m: p.minute!, s: p.second! };
}
/** The start of the Israel-clock bar of `bucketHours` holding t. */
function bucketStart(t: number, bucketHours: number) {
  if (bucketHours === 1) return Math.floor(t / HOUR) * HOUR;
  const c = ilClock(t), floor = c.h - (c.h % bucketHours);
  let at = t - (((c.h - floor) * 60 + c.m) * 60 + c.s) * 1000 - (((t % 1000) + 1000) % 1000);
  // A clock change between the bar's start and t makes the local count an hour off: step onto the bar's real start.
  for (let guard = 0; guard < 2 && ilClock(at).h !== floor; guard++) at += (ilClock(at).h === (floor + 23) % 24 ? 1 : -1) * HOUR;
  return at;
}
/** Every bar of a span, oldest first, the last one holding `now`. */
export function spanBuckets(spec: SpanSpec, now: number): number[] {
  const out = [bucketStart(now, spec.bucketHours)];
  while (out.length < spec.hours / spec.bucketHours) out.unshift(bucketStart(out[0]! - 1, spec.bucketHours));
  return out;
}
/** The bar each row belongs to, in SQL; `col` is a DateTime64 column or now64(3). */
export function bucketSQL(col: string, bucketHours: number) {
  return bucketHours === 1 ? `toStartOfHour(${col})` : bucketHours === 6 ? `toStartOfInterval(${col}, INTERVAL 6 HOUR, '${TZ}')`
    : `toStartOfDay(${col}, '${TZ}')`;
}
/** The oldest bar's start, in SQL (a day is subtracted on the calendar, so a clock change cannot shift midnight). */
export function spanStartSQL(spec: SpanSpec) {
  const n = spec.hours / spec.bucketHours;
  return spec.bucketHours === 24 ? `toDateTime64(toDate(now64(3), '${TZ}') - ${n - 1}, 3, '${TZ}')`
    : `${bucketSQL("now64(3)", spec.bucketHours)} - INTERVAL ${(n - 1) * spec.bucketHours} HOUR`;
}
/** Index of the bar holding t, or -1 before the first; rows at or after the last bar's start belong to it. */
export function bucketIndex(buckets: number[], t: number) {
  if (!Number.isFinite(t) || !buckets.length || t < buckets[0]!) return -1;
  let lo = 0, hi = buckets.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (buckets[mid]! <= t) lo = mid; else hi = mid - 1; }
  return lo;
}

// Agents per Mac. A session counts as an agent; ClickHouse's own clock (now64) is the reference.
// GROUPING SETS adds a total row per bucket (machine ''), counting a conversation seen on both Macs once.
export const agentsNowSQL = `SELECT machine,
 uniqExactIf(session_id, ts >= now64(3) - INTERVAL ${LIMITS.runningMin} MINUTE) AS running_now,
 uniqExactIf(session_id, ts >= now64(3) - INTERVAL 1 HOUR) AS last_hour,
 uniqExact(session_id) AS last_day, max(ts) AS last_event
 FROM tokenlayer.session_events
 WHERE ts >= now64(3) - INTERVAL 1 DAY AND ts <= now64(3) AND session_id != '' AND machine IN ('m1', 'm4')
 GROUP BY GROUPING SETS ((machine), ())
 SETTINGS max_execution_time=5`;
export function agentsSpanSQL(span: AgentSpan) {
  const spec = AGENT_SPANS[span];
  return `SELECT machine, toUnixTimestamp(${bucketSQL("ts", spec.bucketHours)}) AS hour, uniqExact(session_id) AS agents
 FROM tokenlayer.session_events
 WHERE ts >= ${spanStartSQL(spec)} AND ts <= now64(3) AND session_id != '' AND machine IN ('m1', 'm4')
 GROUP BY GROUPING SETS ((machine, hour), (hour)) ORDER BY machine, hour
 SETTINGS max_execution_time=10`;
}
export const agentsHourlySQL = agentsSpanSQL("7d");
export const heartbeatSQL = `SELECT machine, toUnixTimestamp64Milli(max(ingested_at)) AS last_beat,
 argMax(result, ingested_at) AS result, argMax(error_class, ingested_at) AS error_class,
 toUnixTimestamp64Milli(now64(3)) AS now
 FROM tokenlayer.ship_heartbeat
 WHERE ingested_at >= now64(3) - INTERVAL ${LIMITS.heartbeatLookbackDays} DAY AND ingested_at <= now64(3)
 GROUP BY machine
 SETTINGS max_execution_time=5`;
export const clockSQL = `SELECT toUnixTimestamp64Milli(now64(3)) AS now`;

/** `hours` holds one count per bar of `bucket_hours` (an hour on the 7-day span, six hours on 30 days). */
export type MacView = {
  mac: string; name: string; running_now: number; last_hour: number; last_day: number; last_event: string | null;
  heartbeat_age_s: number | null; heartbeat_result: string | null; stale: boolean; words: string;
  hours: number[]; hours_start: string; bucket_hours: number; peak: number;
};
type AgentRows = { machine: string; hour: unknown; agents: unknown }[];
function agentBars(rows: AgentRows, machine: string, buckets: number[]) {
  const hours = buckets.map(() => 0);
  for (const r of rows)
    if (r.machine === machine) {
      const i = bucketIndex(buckets, Number(r.hour) * 1000);
      if (i >= 0) hours[i] = Number(r.agents);
    }
  return hours;
}
export function agents(o: {
  now: number;
  current: { machine: string; running_now: unknown; last_hour: unknown; last_day?: unknown; last_event: unknown }[];
  beats: { machine: string; last_beat: unknown; result: unknown; error_class: unknown }[];
  hourly: AgentRows;
  span?: AgentSpan;
}): MacView[] {
  const spec = AGENT_SPANS[o.span ?? "7d"], buckets = spanBuckets(spec, o.now);
  return MACS.map(({ mac, name }) => {
    const c = o.current.find(r => r.machine === mac), beat = o.beats.find(r => r.machine === mac);
    const beatAt = Number(beat?.last_beat ?? NaN);
    const age = Number.isFinite(beatAt) ? Math.max(0, o.now - beatAt) : null;
    const stale = age === null || age > LIMITS.heartbeatStaleMin * MIN;
    const failing = beat?.result === "error";
    const hours = agentBars(o.hourly, mac, buckets);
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
      stale: stale || failing, words, hours, hours_start: new Date(buckets[0]!).toISOString(),
      bucket_hours: spec.bucketHours, peak: Math.max(0, ...hours),
    };
  });
}
/** Both Macs as one: the total rows (machine ''), where a conversation seen on both Macs counts once. Its counts may be
 * low whenever either Mac's may be, and it says which. */
export function agentsBoth(o: {
  now: number; span?: AgentSpan; macs: MacView[];
  current: { machine: string; running_now: unknown; last_hour: unknown; last_day?: unknown; last_event: unknown }[];
  hourly: AgentRows;
}): MacView {
  const spec = AGENT_SPANS[o.span ?? "7d"], buckets = spanBuckets(spec, o.now);
  const c = o.current.find(r => r.machine === ""), hours = agentBars(o.hourly, "", buckets);
  const low = o.macs.filter(m => m.stale);
  return { mac: "both", name: "Both Macs", running_now: Number(c?.running_now ?? 0), last_hour: Number(c?.last_hour ?? 0),
    last_day: Number(c?.last_day ?? 0), last_event: iso(toMs(c?.last_event)), heartbeat_age_s: null, heartbeat_result: null,
    stale: low.length > 0, words: low.map(m => m.words).join(". "), hours, hours_start: new Date(buckets[0]!).toISOString(),
    bucket_hours: spec.bucketHours, peak: Math.max(0, ...hours) };
}

/**
 * Tokens per shipper-normalized project in the current IST week. Each request belongs to the folder its session was in at the
 * time of that request.
 */
// ISO week begins Monday at midnight in Asia/Jerusalem, including DST transitions.
const weekStart = (now: string) => `toDateTime64(toStartOfWeek(${now}, 1, 'Asia/Jerusalem'), 3, 'Asia/Jerusalem')`;
// Last week's Monday is the Date seven days before this week's: calendar days, so a clock change cannot move it.
const lastWeekStart = (now: string) => `toDateTime64(toStartOfWeek(${now}, 1, 'Asia/Jerusalem') - 7, 3, 'Asia/Jerusalem')`;
/** Each spend span's request window and folder context (two days before the window, as for the week, up to the window's
 * end: a closed week reads no folder from later, so it never changes). session_events keeps 30 days, so on the 30-day
 * span the oldest requests can find no folder ("No folder recorded"). */
const spendWindow = (span: SpendSpan, now: string): { requests: string; from: string; end: string } => ({
  week: { requests: `ts >= ${weekStart(now)} AND ts <= ${now}`,
    from: `${weekStart(now)} - INTERVAL ${LIMITS.spendContextLookbackDays} DAY`, end: `<= ${now}` },
  lastweek: { requests: `ts >= ${lastWeekStart(now)} AND ts < ${weekStart(now)}`,
    from: `${lastWeekStart(now)} - INTERVAL ${LIMITS.spendContextLookbackDays} DAY`, end: `< ${weekStart(now)}` },
  "30d": { requests: `ts >= ${now} - INTERVAL 30 DAY AND ts <= ${now}`,
    from: `${now} - INTERVAL ${30 + LIMITS.spendContextLookbackDays} DAY`, end: `<= ${now}` },
})[span];
/** A moment of the asker's clock in SQL; without one, the store's own. */
export const momentSQL = (at?: number) => at === undefined ? "now64(3)" : `fromUnixTimestamp64Milli(${Math.floor(at)})`;
/** `at`: the window ends there, on the asker's clock, so the rows are of the week the asker says they are of. */
export function spendSpanSQL(span: SpendSpan, at?: number) {
  const w = spendWindow(span, momentSQL(at));
  // Most sessions stay in one folder for their whole context (36 of 10,220 moved over 30 days on 2 Dec).
  // session_folder_days (schema/016) knows every folder a session's events have, sometimes one more (a replaced row's), so
  // one folder there is the only one there can be. The other sessions read session_events, once, for where they moved:
  //  - sessions with more than one folder;
  //  - sessions whose newest event may have expired: session_events might hold none, and then no folder is recorded.
  // Until the table is filled (or once its view is gone) session_events itself says which sessions have one folder, as it
  // did before there was a table: slower, never a different answer.
  // A day's row overlaps the window exactly when one of its events is inside: every window is longer than a day, so it
  // cannot fall between a day's first and last event.
  return `WITH ${FOLDERS_READY_SQL} AS ready, req AS (
 SELECT session_id, ts, total_tokens, model FROM tokenlayer.proxy_usage FINAL
 WHERE ${w.requests} AND provider = 'claude'
 ), sessions AS (
 -- Bounded context includes the two days before the window. Shipper project rolls worktrees into their repo.
 SELECT session_id, any(folder) AS only,
 uniqExact(folder) = 1 AND (NOT ready OR max(last_ts) >= now64(3) - INTERVAL ${SESSION_RETENTION_DAYS - 1} DAY) AS settled
 FROM (
 SELECT session_id, folder, last_ts FROM tokenlayer.session_folder_days
 WHERE ready AND session_id != '' AND day >= toDate(${w.from}, 'UTC') AND first_ts ${w.end} AND last_ts >= ${w.from}
 UNION ALL
 SELECT session_id, if(project != '', project, '(other)') AS folder, max(ts) AS last_ts FROM tokenlayer.session_events
 WHERE NOT ready AND ts >= ${w.from} AND ts ${w.end} AND session_id != '' AND (cwd != '' OR project != '')
 AND session_id IN (SELECT session_id FROM tokenlayer.proxy_usage WHERE ${w.requests} AND provider = 'claude')
 GROUP BY session_id, folder
 ) GROUP BY session_id
 ), moves AS (
 -- Do not bucket by minute: X → Y → X can happen within the same minute.
 SELECT session_id, ts AS at, argMax(if(project != '', project, '(other)'), tuple(ingested_at, byte_offset, content_hash)) AS folder
 FROM tokenlayer.session_events
 WHERE ts >= ${w.from} AND ts ${w.end} AND session_id != '' AND (cwd != '' OR project != '')
 AND session_id IN (SELECT session_id FROM tokenlayer.proxy_usage WHERE ${w.requests} AND provider = 'claude'
 AND session_id IN (SELECT session_id FROM sessions WHERE NOT settled))
 GROUP BY session_id, ts
 ), changes AS (
 -- Only where the folder changes. The first one counts from the beginning of time: a request before the session's first
 -- event takes its earliest folder.
 SELECT session_id, if(before = '', toDateTime64(0, 3, 'UTC'), at) AS at, folder FROM (
 SELECT session_id, at, toString(folder) AS folder, lagInFrame(toString(folder)) OVER (PARTITION BY session_id ORDER BY at
 ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS before FROM moves
 ) WHERE folder != before
 ) SELECT multiIf(r.session_id = '', '(no session id)', s.settled, s.only, m.folder != '', m.folder,
 '(no folder recorded)') AS project,
 count() AS requests, sum(r.total_tokens) AS tokens,
 sumIf(r.total_tokens, startsWith(r.model, 'claude-fable-')) AS fable_tokens,
 ${modelTokenSums("r.model", "r.total_tokens")},
 toUnixTimestamp64Milli(max(r.ts)) AS newest
 FROM req r
 LEFT JOIN sessions s ON r.session_id = s.session_id
 ASOF LEFT JOIN changes m ON r.session_id = m.session_id AND r.ts >= m.at
 GROUP BY project ORDER BY tokens DESC
 SETTINGS max_execution_time=5`;
}
export const spendSQL = spendSpanSQL("week");

export type SpendRow = { project: string; requests: number; tokens: number; fable_tokens: number } & ModelTokenFields<number>;
type SpendQueryRow = { project: string; requests: unknown; tokens: unknown; fable_tokens: unknown; newest: unknown } & ModelTokenFields<unknown>;
const SPEND_WORDS: Record<SpendSpan, { window: string; none: string }> = {
  week: { window: "current ISO week (Asia/Jerusalem)", none: "No requests recorded this week" },
  lastweek: { window: "previous ISO week (Asia/Jerusalem)", none: "No requests recorded last week" },
  "30d": { window: "last 30 days", none: "No requests recorded in the last 30 days" },
};
export function spend(rows: SpendQueryRow[], now: number, span: SpendSpan = "week") {
  const projects = new Map<string, SpendRow>();
  for (const r of rows) {
    const project = displayProject(r.project);
    const sum = projects.get(project) ?? { project, requests: 0, tokens: 0, fable_tokens: 0 };
    sum.requests += Number(r.requests);
    sum.tokens += Number(r.tokens);
    sum.fable_tokens += Number(r.fable_tokens);
    const models = modelTokenNumbers(r);
    for (const key of Object.keys(models) as (keyof typeof models)[])
      sum[key] = (sum[key] ?? 0) + models[key]!;
    projects.set(project, sum);
  }
  const list = [...projects.values()].sort((a, b) => b.tokens - a.tokens);
  const newest = Math.max(...rows.map(r => Number(r.newest)).filter(Number.isFinite), -Infinity);
  const age = Number.isFinite(newest) ? Math.max(0, now - newest) : null;
  const total = list.reduce((n, r) => n + r.tokens, 0);
  // Last week is closed: its newest request is old by design, so it never says the feed stopped.
  if (span === "lastweek")
    return { span, window: SPEND_WORDS[span].window, total, rows: list, newest_request_at: iso(newest), stale: false,
      words: age === null ? SPEND_WORDS[span].none : "Last week, closed" };
  return {
    span,
    window: SPEND_WORDS[span].window,
    total,
    rows: list,
    newest_request_at: iso(newest),
    stale: age === null || age > LIMITS.spendStaleMin * MIN,
    words: age === null ? SPEND_WORDS[span].none
      : age > LIMITS.spendStaleMin * MIN ? `Newest request ${ago(age)}: request records may have stopped arriving`
        : `Newest request ${ago(age)}`,
  };
}
