import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { LIMITS, pace, type Meter } from "../../src/dashboard/overview";

export const MIN = 60_000, HOUR = 60 * MIN;
const WEEK_HOURS = 168, MAX_HOURS = 30 * 24, TOLERANCE = 30 * MIN;
const spans = [1, 3, 6] as const;
const horizons = ["6h", "24h", "reset"] as const;
type Horizon = typeof horizons[number];
const paceNames = ["pace1", "pace3", "pace6"] as const;
const baselineNames = [...paceNames, "seasonal"] as const;
const modelNames = [...baselineNames, "chronos"] as const;
type Baselines = Record<typeof baselineNames[number], number | null>;
type Model = typeof modelNames[number];
type Provider = "claude" | "codex" | "cursor" | "antigravity" | "kiro";
export type Row = { at: number; available: number; pct: number; reset: number | null };
export type Series = { provider: Provider; meter: string; segment: number; start: number; end: number; rows: Row[] };
type Export = { cutoff: number; series: Series[] };
export type Request = { id: number; values: (number | null)[]; steps: number };
type Ticket = { origin: number; anchor: Row; nominal: number; horizon: Horizon; forecast: Baselines; request: Request | null };
type Plan = { ticks: number; noFresh: number; unknownReset: number; tickets: Ticket[]; nextId: number };

const clamp = (pct: number) => Math.max(0, Math.min(100, pct));
const iso = (at: number) => new Date(at).toISOString();
const hour = (at: number) => Math.floor(at / HOUR) * HOUR;
const timestamp = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0 && String(v).length === 13;
const percent = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;
const object = (v: unknown, keys: string[]): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === keys.length &&
  keys.every(k => Object.hasOwn(v, k));
const providers = ["claude", "codex", "cursor", "antigravity", "kiro"];
const meterId = /^(weekly|fable|primary|secondary|individual|binding-(5h|7d|30d|monthly|other)|total|auto|api|gemini-(5h|weekly)|other-(5h|weekly)|gemini|other|5h|7d|30d|monthly)$/;

export function parseExport(value: unknown): Export {
  if (!object(value, ["cutoff", "series"]) || !timestamp(value.cutoff) || !Array.isArray(value.series))
    throw Error("Invalid numeric export envelope");
  const cutoff = value.cutoff;
  const seen = new Set<string>();
  const series = value.series.map((s: unknown): Series => {
    if (!object(s, ["provider", "meter", "segment", "start", "end", "rows"]) ||
        typeof s.provider !== "string" || !providers.includes(s.provider) ||
        typeof s.meter !== "string" || !meterId.test(s.meter) ||
        typeof s.segment !== "number" || !Number.isSafeInteger(s.segment) || s.segment < 1 ||
        !timestamp(s.start) || !timestamp(s.end) || s.start < cutoff - MAX_HOURS * HOUR ||
        s.end > cutoff || s.end <= s.start || !Array.isArray(s.rows))
      throw Error("Invalid series metadata");
    const key = `${s.provider}/${s.meter}/${s.segment}`;
    if (seen.has(key)) throw Error("Duplicate series");
    seen.add(key);
    const start = s.start, end = s.end;
    const rows = s.rows.map((r: unknown): Row => {
      if (!object(r, ["at", "available", "pct", "reset"]) || !timestamp(r.at) ||
          r.at < start || r.at >= end || !timestamp(r.available) || r.available < r.at || r.available > cutoff ||
          !percent(r.pct) || (r.reset !== null && !timestamp(r.reset))) throw Error("Invalid observation");
      return { at: r.at, available: r.available, pct: r.pct, reset: r.reset };
    }).sort((a, b) => a.at - b.at);
    if (rows.some((r, i) => i > 0 && r.at === rows[i-1]!.at)) throw Error("Ambiguous observations at one timestamp");
    return { provider: s.provider as Provider, meter: s.meter, segment: s.segment, start, end, rows };
  });
  return { cutoff, series };
}

type Episode = { start: number; stop: number; reset: number | null };
type Point = { row: Row; episode: Episode };
const activeReset = (r: Row) => r.reset !== null && r.reset > r.at ? r.reset : null;

/** Keep all observations, including those that disprove continuity. Drops alone do not establish a new reset clock. */
function episodes(rows: Row[], provider: Provider): Point[] {
  let episode: Episode | undefined, high = 0;
  return rows.map((row, i) => {
    const reset = activeReset(row);
    const drop = provider === "claude" ? high - row.pct >= 2 : high - row.pct > .5;
    if (!episode || episode.reset !== reset || drop) {
      if (episode) episode.stop = i;
      episode = { start: i, stop: rows.length, reset };
      high = row.pct;
    } else {
      high = Math.max(high, row.pct);
    }
    return { row, episode };
  });
}

type ChartRow = { read_at: string; pct: number; reset_at: string | null };
type VendorPace = (rows: ChartRow[], observed: number, windowHours: number) => { per: number | null };
let cachedVendorPace: VendorPace | undefined;
function vendorPace(): VendorPace {
  if (cachedVendorPace) return cachedVendorPace;
  // The dashboard already exports its pure model for VM-based tests. Load the checked-out source, without a DOM.
  const context: { TL?: { vendorPace: VendorPace } } = {};
  runInNewContext(readFileSync(new URL("../../src/dashboard/overview.js", import.meta.url), "utf8"), context);
  if (!context.TL) throw Error("Vendor pace unavailable");
  return cachedVendorPace = context.TL.vendorPace;
}
function paceRates(rows: Row[], anchor: Row, origin: number, provider: Provider) {
  const recent = rows.filter(r => r.at >= origin - 6 * HOUR - LIMITS.quotaStaleMin * MIN - HOUR);
  if (provider === "claude") {
    const samples = recent.map(r => ({ at: r.at, pct: r.pct, reset: r.reset ?? NaN }));
    const m: Meter = { state: "fresh", pct: anchor.pct, observed_at: iso(anchor.at),
      reset_at: iso(anchor.reset!), status: "", age_s: (origin - anchor.at) / 1000, words: "" };
    return spans.map(span => pace(samples, m, origin, span).per_hour);
  }
  const buckets = new Map<number, Row>();
  for (const r of recent) buckets.set(hour(r.at), r);
  const samples = [...buckets.values()].map(r => ({ read_at: iso(r.at), pct: r.pct, reset_at: r.reset === null ? null : iso(r.reset) }));
  // This leading row also anchors the read-hour bucket. Avoid adding a duplicate at the identical time.
  return spans.map(span => vendorPace()(samples, anchor.at, span).per);
}

/** Last actual observation in each trailing hour (lower bound exclusive), selected from origin-visible history. */
function grid(points: Point[], origin: number): (Point | null)[] {
  const first = Math.min(origin, Math.ceil(points[0]!.row.at / HOUR) * HOUR);
  const slots: (Point | null)[] = [];
  let i = 0;
  for (let clock = first; clock <= origin; clock += HOUR) {
    while (i < points.length && points[i]!.row.at <= clock) i++;
    const p = points[i-1];
    slots.push(p && p.row.at > clock - HOUR ? p : null);
  }
  return slots;
}
function seasonRates(slots: (Point | null)[], length: number) {
  return Array.from({ length }, (_, offset) => {
    const rates: number[] = [];
    for (let i = slots.length + offset - WEEK_HOURS; i >= 1; i -= WEEK_HOURS) {
      if (i >= slots.length) continue; // no interval ending beyond the origin
      const a = slots[i-1], b = slots[i];
      if (!a || !b || !a.episode.reset || a.episode !== b.episode || b.row.at - a.row.at < 15 * MIN) continue;
      rates.push(Math.max(0, b.row.pct - a.row.pct) * HOUR / (b.row.at - a.row.at));
    }
    return rates.length >= 2 ? rates.reduce((a, b) => a + b, 0) / rates.length : null;
  });
}
function seasonalForecast(rates: (number | null)[], pct: number, hours: number): number | null {
  let accumulated = pct;
  for (let i = 0; i < hours; i++) {
    const rate = rates[i];
    if (rate === null || rate === undefined) return null;
    accumulated += rate * Math.min(1, hours - i);
  }
  return clamp(accumulated);
}

export function planSeries(s: Series, idStart = 0): Plan {
  const tickets: Ticket[] = [];
  let id = idStart, ticks = 0, noFresh = 0, unknownReset = 0;
  for (let origin = Math.ceil(s.start / HOUR) * HOUR; origin < s.end; origin += HOUR) {
    ticks++;
    // Input order is observation time. A later publication does not get to rewrite a historical origin.
    const visible = s.rows.filter(r => r.available <= origin && r.at <= origin);
    const anchor = visible.at(-1);
    const freshMinutes = s.provider === "antigravity" ? 30 : LIMITS.quotaStaleMin;
    if (!anchor || origin - anchor.at > freshMinutes * MIN) { noFresh++; continue; }
    const reset = activeReset(anchor);
    if (reset === null || reset <= origin) { unknownReset++; continue; }
    const due = [
      { horizon: "6h", nominal: origin + 6 * HOUR },
      { horizon: "24h", nominal: origin + 24 * HOUR },
      { horizon: "reset", nominal: reset },
    ].filter(x => x.horizon === "reset" ? x.nominal - origin >= HOUR : x.nominal < reset) as
      { horizon: Horizon; nominal: number }[];
    if (!due.length) continue;

    const points = episodes(visible, s.provider), current = points.at(-1)!.episode;
    const slots = grid(points, origin);
    const context = slots.map(p => p?.episode === current ? p.row.pct : null).slice(-WEEK_HOURS);
    const first = context.findIndex(p => p !== null);
    const values = first < 0 ? [] : context.slice(first);
    const maxSteps = Math.min(MAX_HOURS, Math.ceil(Math.max(...due.map(d => d.nominal - origin)) / HOUR));
    const rates = seasonRates(slots, maxSteps);
    const request = values.filter(v => v !== null).length >= 4 ? { id: id++, values, steps: maxSteps } : null;
    const pace = paceRates(visible, anchor, origin, s.provider);
    for (const d of due) {
      const fromObservation = (d.nominal - anchor.at) / HOUR;
      const projected = (i: number) => pace[i] == null ? null : clamp(anchor.pct + pace[i]! * fromObservation);
      tickets.push({ origin, anchor, ...d, request: (d.nominal - origin) / HOUR <= maxSteps ? request : null,
        forecast: { pace1: projected(0), pace3: projected(1), pace6: projected(2),
          seasonal: seasonalForecast(rates, anchor.pct, (d.nominal - origin) / HOUR) } });
    }
  }
  return { ticks, noFresh, unknownReset, tickets, nextId: id };
}

const spanFor = (t: Ticket) => t.horizon === "reset"
  ? { lower: t.nominal - TOLERANCE, upper: t.nominal }
  : { lower: t.nominal - TOLERANCE, upper: Math.min(t.nominal + TOLERANCE, t.anchor.reset!) };
export function mature(t: Ticket, s: Series): boolean {
  return spanFor(t).upper <= s.end;
}
function observationIndex(rows: Row[], at: number): number {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid]!.at < at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
function label(s: Series, full: Point[], t: Ticket) {
  const cycle = full[observationIndex(s.rows, t.anchor.at)]!.episode;
  const next = full[cycle.stop]?.row;
  const completed = next !== undefined && next.at >= t.anchor.reset! &&
    next.reset !== null && next.reset > next.at && next.reset !== t.anchor.reset!;
  if (!mature(t, s)) return { reason: "rightCensored", completed } as const;
  if (cycle.reset !== t.anchor.reset || (next && next.at < t.anchor.reset! && next.at <= t.nominal))
    return { reason: "cycleMismatch", completed } as const;
  const { lower, upper } = spanFor(t);
  const first = observationIndex(s.rows, lower);
  let best: Row | undefined;
  for (let i = first; i < s.rows.length && s.rows[i]!.at < upper; i++) {
    const point = full[i]!;
    if (point.episode !== cycle || point.row.at <= t.origin) continue;
    if (t.horizon === "reset" || !best ||
        Math.abs(point.row.at-t.nominal) < Math.abs(best.at-t.nominal)) best = point.row;
  }
  return best ? { row: best, completed } as const : { reason: "noObservation", completed } as const;
}

export type Predictions = Map<number, (number | null)[]>;
function chronosForecast(t: Ticket, preds: Predictions) {
  if (!t.request) return null;
  const levels = preds.get(t.request.id);
  if (!levels) return null;
  const elapsed = (t.nominal - t.origin) / HOUR;
  const hi = levels[Math.ceil(elapsed)-1];
  if (hi == null) return null;
  if (Number.isInteger(elapsed)) return clamp(hi);
  const lo = levels[Math.floor(elapsed)-1];
  return lo == null ? null : clamp(lo + (hi-lo) * (elapsed % 1));
}

const ratio = (numerator: number, denominator: number) => denominator === 0 ? null : numerator / denominator;
const stats = (values: number[]) => ({ n: values.length,
  mean: ratio(values.reduce((a, b) => a + b, 0), values.length),
  min: values.length ? Math.min(...values) : null, max: values.length ? Math.max(...values) : null });
type Scored = { ticket: Ticket; truth: ReturnType<typeof label>; predictions: Record<Model, number | null> };
const models = <T>(names: readonly Model[], f: (m: Model) => T) =>
  Object.fromEntries(names.map(m => [m, f(m)])) as Record<Model, T>;
function sample(items: Scored[], names: readonly Model[]) {
  const eligible = items.filter(x => x.truth.reason !== "rightCensored").length;
  const labeled = items.flatMap(x => x.truth.row ? [{ ...x, actual: x.truth.row.pct }] : []);
  const paired = labeled.filter(x => names.every(m => x.predictions[m] !== null));
  const errors = (m: Model, rows: typeof labeled) => rows.flatMap(x => {
    const prediction = x.predictions[m];
    return prediction === null ? [] : [Math.abs(prediction - x.actual)];
  });
  const mae = models(names, m => stats(errors(m, paired)).mean);
  const available = models(modelNames, m => {
    const { n, mean } = stats(errors(m, labeled));
    return { n, mae: mean, coverage: ratio(n, labeled.length) };
  });
  const improvement = (candidate: Model) => Object.fromEntries(paceNames.map(p =>
    [p, mae[p] == null || mae[candidate] == null ? null : mae[p]! - mae[candidate]!]));
  return { eligible, labeled: labeled.length, targetCoverage: ratio(labeled.length, eligible),
    uniqueTargets: new Set(labeled.map(x => x.truth.row!.at)).size,
    available, paired: { n: paired.length, coverage: ratio(paired.length, labeled.length), mae,
      improvementPP: Object.fromEntries(names.filter(m => !paceNames.some(p => p === m)).map(m => [m, improvement(m)])) } };
}

export function scoreSeries(s: Series, plan: Plan, preds: Predictions = new Map()) {
  const full = episodes(s.rows, s.provider);
  return horizons.map(horizon => {
    const items = plan.tickets.filter(t => t.horizon === horizon).map(ticket => ({
      ticket, truth: label(s, full, ticket), predictions: { ...ticket.forecast, chronos: chronosForecast(ticket, preds) },
    }));
    const byReset = new Map<number, Scored[]>();
    for (const item of items) {
      const reset = item.ticket.anchor.reset!;
      const bucket = byReset.get(reset) ?? [];
      bucket.push(item);
      byReset.set(reset, bucket);
    }
    const main = sample(items, modelNames);
    const secondary = (group: Scored[]) => ({
      seasonalVsPace: sample(group, baselineNames).paired,
      chronosVsPace: sample(group, [...paceNames, "chronos"]).paired,
      paceOnly: sample(group, paceNames).paired,
    });
    const cycles = [...byReset.values()].map((group, i) => ({
      cycle: i + 1, completed: group.some(x => x.truth.completed), ...sample(group, modelNames), ...secondary(group),
    }));
    const adequate = cycles.filter(c => c.completed && c.paired.n >= 5);
    const enough = main.paired.n >= 30 && adequate.length >= 5 && (main.targetCoverage ?? 0) >= .5 &&
      (main.paired.coverage ?? 0) >= .8;
    const screens = (["seasonal", "chronos"] as const).map(model => {
      const best = Math.min(...paceNames.map(p => main.paired.mae[p] ?? Infinity));
      const improvement = best - (main.paired.mae[model] ?? Infinity);
      const wins = adequate.filter(c => c.paired.mae[model]! < Math.min(...paceNames.map(p => c.paired.mae[p]!))).length;
      return { model, adequateCycles: adequate.length, cyclesImproved: wins,
        result: !enough ? "INSUFFICIENT_EVIDENCE" :
          improvement >= 1 && improvement >= .1 * best && wins / adequate.length >= .8 ? "MEETS_SCREEN" : "BELOW_SCREEN" };
    });
    return {
      horizon, ticks: plan.ticks, noFresh: plan.noFresh, unknownReset: plan.unknownReset,
      structurallyIneligible: plan.ticks - plan.noFresh - plan.unknownReset - items.length,
      targetReasons: {
        rightCensored: items.filter(x => x.truth.reason === "rightCensored").length,
        cycleMismatch: items.filter(x => x.truth.reason === "cycleMismatch").length,
        noObservation: items.filter(x => x.truth.reason === "noObservation").length,
      },
      targetOffsetMin: stats(items.flatMap(x => x.truth.row ? [(x.truth.row.at - x.ticket.nominal) / MIN] : [])),
      realizedLeadMin: stats(items.flatMap(x => x.truth.row ? [(x.truth.row.at - x.ticket.origin) / MIN] : [])),
      ...main, ...secondary(items), cycles, screens,
    };
  });
}
