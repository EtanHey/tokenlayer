import { RESET_TOLERANCE_MS } from "../forecast/rough";
import { H, WEEK, dotted, nextReset, project, type Point, type Short, type Span, type Usual } from "./project";

export type Sample = { at: number; left: number; reset: number | null };
export const validReading = (r: Sample) => r.left >= 0 && r.left <= 100 && (r.reset === null || r.reset >= r.at);
export type Series = { account: string; rows: Sample[]; windowMs?: number; cool?: number; saved?: number[];
  /** When this account was first read at all, where that is known. Before it, it is no part of the pool. */
  first?: number;
  /** False: nobody knows what was used after a passed deadline, so the line ends there instead of standing at 100. */
  refills?: false;
  /** Undefined falls back to history. Null means history cannot stand for now. */
  selected?: Sample | null;
  all?: Pick<Series, "rows" | "saved" | "selected">; closed?: Span[];
  // As `closed`, when All models is used at the pace of its average week.
  closedUsual?: Span[] };
type Segment = { kind: "read" | "same" | "unknown"; pts: Point[] };
const byTime = (a: { at: number }, b: { at: number }) => a.at - b.at;

function earlyReset(previous: Sample, next: Sample, requireNewDeadline = false) {
  const moved = previous.reset !== null && next.reset !== null &&
    next.reset > previous.reset + RESET_TOLERANCE_MS;
  return (moved && next.left > previous.left) || (!requireNewDeadline && next.left - previous.left >= 40);
}

// Sessions supply a level only. Never carry a high-water mark through a vendor reset.
export function codex(vendor: Sample[], sessions: Sample[]) {
  let reset: number | null = null, left = 100;
  const readings = new Set(vendor);
  let anchored = false, ignoreUntil = 0;
  let candidate: Sample | undefined;
  const result: Sample[] = [];
  const endMinute = (at: number) => (Math.floor(at / 60_000) + 1) * 60_000;
  for (const row of [...vendor, ...sessions].filter(r => !r.reset || r.at < r.reset).sort(byTime)) {
    if (reset !== null && row.at >= reset) {
      candidate = undefined;
      ignoreUntil = endMinute(reset);
      reset = null;
      left = 100;
    }
    if (readings.has(row)) {
      candidate = undefined;
      if (!anchored || earlyReset(result.at(-1)!, row, true)) {
        left = 100;
        ignoreUntil = endMinute(row.at);
      }
      anchored = true;
      reset = row.reset ?? reset;
    } else {
      if (!anchored || row.at < ignoreUntil) continue;
      // Require consecutive readings in distinct minutes so a single late line cannot reset a week.
      if (earlyReset({ at: row.at, left, reset }, row)) {
        if (!candidate) { candidate = row; continue; }
        if (row.at < endMinute(candidate.at)) continue;
        reset = null;
        left = candidate.left;
        result.push({ ...candidate, reset });
      }
      candidate = undefined;
    }
    left = Math.min(left, row.left);
    result.push({ at: row.at, left, reset });
  }
  return result;
}

export function timeline({ rows, saved = [], selected, refills, windowMs }: Pick<Series, "rows" | "saved" | "selected" | "refills" | "windowMs">, now: number) {
  const events: (Sample & { step?: boolean; saved?: boolean; gap?: Segment["kind"] })[] = [];
  let previous: Sample | undefined;
  const unused = new Set(saved);
  const seenAtTime = new Set<string>();
  for (const row of rows.filter(r => r.at <= now && validReading(r)).sort(byTime)) {
    if (previous?.at !== row.at) seenAtTime.clear();
    const key = `${row.left}:${row.reset}`;
    if (seenAtTime.has(key)) continue;
    seenAtTime.add(key);
    // A reading stamped with its own deadline still belongs to the ending week.
    if (previous?.reset && previous.reset <= row.at && previous.reset !== row.reset) {
      events.push({ at: previous.reset, reset: null, left: 100, step: true,
        gap: previous.left === 0 ? "same" : row.at - previous.at > 2 * H ? "unknown" : "read" });
    } else if (previous && row.reset !== row.at && earlyReset(previous, row)) {
      // Like the ledger's minimum drop. Detection can lag the first refilled reading.
      const proof = [...unused].find(t => t > previous!.at && t <= Math.min(now, row.at + H));
      if (proof !== undefined) unused.delete(proof);
      events.push({ at: row.at, reset: row.reset, left: 100, step: true, saved: proof !== undefined,
        gap: previous.left === 0 ? "same" : "read" });
    }
    const last = events.at(-1);
    const gap = last && row.at - last.at > 2 * H
      ? last.left === row.left && !last.step ? "same" : "unknown" : "read";
    events.push({ ...row, gap });
    previous = row;
  }
  if (selected === null) return events;
  if (refills === false && previous?.reset && previous.reset <= now) {
    // An empty meter stays empty up to its reset; that much is known.
    if (previous.left === 0) events.push({ ...previous, at: previous.reset, gap: "same" });
    return events;
  }
  if (previous?.reset && previous.reset <= now) {
    const reset = nextReset(previous.reset, now, windowMs);
    events.push({ at: previous.reset, reset, left: 100, step: true,
      gap: previous.left === 0 ? "same" : "unknown" });
    if (previous.left === 0 && previous.reset < now)
      events.push({ at: now, reset, left: 100, gap: "same" });
  } else if (previous?.left === 0 && previous.reset && previous.at < now)
    events.push({ ...previous, at: now, gap: "same" });
  return events;
}

// When a short (five-hour) limit was empty: nobody could serve until it refreshed.
export function holdsOf(short: Sample[]) {
  const holds: Point[] = [];
  for (const r of [...short].sort(byTime)) {
    const last = holds.at(-1);
    if (last && last[1] > r.at) last[1] = r.at;
    if (!r.left && r.reset && r.reset > r.at) holds.push([r.at, r.reset]);
  }
  return holds;
}

export function history(series: Series[], now: number, short: Sample[] = [], shown = 96 * H) {
  const shownFrom = now - shown;
  const past_resets: { t: number; gain: number; account: string; used_saved: boolean }[] = [];
  const holds = holdsOf(short);
  const covered = (from: number, to: number) => {
    let ms = Math.max(0, to - from);
    for (const [a,b] of holds) ms -= Math.max(0, Math.min(to,b) - Math.max(from,a));
    return ms / H;
  };
  const levels = new Map<string, number>(), past: Segment[] = [];
  const low = new Map<string, number>();
  // The all-model gate affects serving time, never the numerator of Fable's own demand.
  const gates = series.flatMap(s => s.all ? timeline(s.all, now)
    .map(e => ({ at: e.at, account: s.account, blocked: e.left === 0 })) : []).sort(byTime);
  const blocked = new Set<string>();
  let gate = 0;
  function servingTime(from: number, to: number) {
    if (!gates.length) return covered(from, to);
    const available = () => [...levels].some(([id,left]) => left > 0 && !blocked.has(id));
    let hours = 0;
    while (gate < gates.length && gates[gate]!.at <= to) {
      const change = gates[gate++]!;
      if (available()) hours += covered(from, change.at);
      from = Math.max(from, change.at);
      if (change.blocked) blocked.add(change.account);
      else blocked.delete(change.account);
    }
    return hours + (available() ? covered(from, to) : 0);
  }
  let through = now;
  const events = series.flatMap(s => {
    const rows = timeline(s, now);
    // Another account's later sample cannot extend the pool past a withheld reading.
    if (s.selected === null) through = Math.min(through, rows.at(-1)?.at ?? -Infinity);
    return rows.map((e,i) => ({ ...e, account: s.account, since: rows[i-1]?.at ?? e.at }));
  }).sort(byTime);
  const day = { hours: 0, used: 0 }, week = { hours: 0, used: 0 };
  let last: Point | undefined;
  const append = (kind: Segment["kind"], p: Point) => {
    const segment = past.at(-1);
    if (segment?.kind === kind) segment.pts.push(p);
    else past.push({ kind, pts: last && last[0] >= shownFrom ? [last, p] : [p] });
  };
  let poolStart: number | undefined;
  for (const e of events) {
    if (e.at > through) break;
    const old = levels.get(e.account);
    const priorLow = low.get(e.account) ?? e.left;
    low.set(e.account, e.step ? 100 : Math.min(priorLow, e.left));
    const split = Math.max(last?.[0] ?? e.at, now - 24 * H);
    if (last && last[1] > 0) {
      const earlier = servingTime(Math.max(last[0], now - WEEK), Math.min(split,e.at));
      const recent = servingTime(split, e.at);
      day.hours += recent;
      week.hours += earlier + recent;
    }
    if (e.step && e.at >= shownFrom && old !== undefined)
      past_resets.push({ t: e.at, gain: 100 - old, account: e.account, used_saved: !!e.saved });
    levels.set(e.account, e.left);
    // A reading can arrive after the daily lookup found no history for this account.
    if (series.some(s => (s.first === undefined || s.first <= e.at) && !levels.has(s.account))) continue;
    poolStart ??= e.at;
    const sum = [...levels.values()].reduce((a,b) => a + b, 0);
    const before = sum - e.left + (old ?? e.left);
    if (last) {
      for (const [bucket, span] of [[day, 24 * H], [week, WEEK]] as const) {
        // Another account's intervening reads do not shorten this account's sample interval.
        if (!e.step && e.at > now - span) {
          const start = Math.max(poolStart, now - span);
          const fraction = e.since < start ? (e.at - start) / (e.at - e.since) : 1;
          bucket.used += Math.max(0, priorLow - e.left) * fraction;
        }
      }
    }
    if (e.at >= shownFrom) {
      if (last && last[0] < shownFrom && (e.gap === "same" || e.step && old === 0)) {
        last = [shownFrom, last[1]];
        past.push({ kind: "same", pts: [last] });
      }
      // An account that joins the pool lifts the line at once, as a reset does.
      if (last && old === undefined) append("read", [e.at, sum - e.left]);
      if (e.step) {
        append(e.gap ?? "read", [e.at, before]);
        last = [e.at, before];
        append("read", [e.at, sum]);
      } else append(e.gap ?? "read", [e.at, sum]);
    }
    last = [e.at, sum];
  }
  const basis = day.hours >= 6 ? day : week;
  return { past, past_resets, burn: { basis_h: basis.hours, per_h: basis.hours ? basis.used / basis.hours : 0 } };
}

export function limit(...args: Parameters<typeof forecast>) {
  const { outages, outagesUsual, own, ...shown } = forecast(...args);
  return shown;
}

/** One account of a limit by itself, for the Claude routing page: what was read, and its level now. Another account's
 * missing reading changes nothing here. `left` null: no reading. */
export function alone(s: Series, now: number) {
  const latest = s.selected === undefined ? timeline(s, now).at(-1) : s.selected;
  const passed = latest?.reset != null && latest.reset < now;
  const { past, past_resets } = history([s], now);
  return { left: latest ? passed ? 100 : latest.left : null, reset: latest ? passed ? nextReset(latest.reset!, now, s.windowMs) : latest.reset : null,
    read_at: latest ? s.selected?.at ?? Math.max(...s.rows.filter(r => r.at <= now).map(r => r.at)) : null, past, past_resets };
}

// A limit as the page gets it, plus `own`, its forecast account by account (project.ts), and `outages`: when its forecast
// has each account at 0, for the limit that depends on it
// (`outagesUsual`: when its average week has; missing when it has no average line). The average line is the same projection at another pace, so its rules are too.
export function forecast(id: string, label: string, series: Series[], now: number, mode?: string, short?: Short, windows?: Sample[],
  usual?: Usual | null) {
  const accounts = series.flatMap(s => {
    const latest = s.selected === undefined ? timeline(s, now).at(-1) : s.selected;
    const all = s.all && (s.all.selected === undefined ? timeline(s.all, now).at(-1) : s.all.selected);
    const blockedUntil = all?.left === 0 ? all.reset ?? Infinity : undefined;
    const read_at = s.selected?.at ?? s.rows.reduce((t,r) => r.at <= now && validReading(r) ? Math.max(t,r.at) : t, 0);
    return latest ? [{ account: s.account, cool: s.cool, left: latest.left, reset: latest.reset, windowMs: s.windowMs,
      blockedUntil, read_at, closed: s.closed, closedUsual: s.closedUsual }] : [];
  });
  const complete = accounts.length === series.length && accounts.length > 0;
  const { past, past_resets, burn } = history(series, now, windows);
  const projection = project(complete ? accounts : [], now, burn.per_h, mode, short);
  const week = usual && complete ? project(accounts.map(a => ({ ...a, closed: a.closedUsual })), now, usual.rate, mode, short) : null;
  const average = week && dotted(usual!, week);
  const active = projection.each.filter(a => a.left > 0);
  const measured = active.length ? active : projection.each;
  const read_at = measured.length ? Math.min(...measured.map(a => a.read_at!)) : null;
  return { id, label, capacity: 100 * series.length, read_at, past, past_resets,
    burn: complete ? burn : null, ...projection, average, outagesUsual: average ? week!.outages : undefined };
}
