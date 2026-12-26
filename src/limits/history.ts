import { H, WEEK, project, type Point, type Short } from "./project";

export type Sample = { at: number; left: number; reset: number | null };
export type Series = { account: string; rows: Sample[]; cool?: number };
type Segment = { kind: "read" | "same" | "unknown"; pts: Point[] };
const byTime = (a: Sample, b: Sample) => a.at - b.at;

// Sessions supply a level only. Never carry a high-water mark through a vendor reset.
export function codex(vendor: Sample[], sessions: Sample[]) {
  let reset: number | null = null, left = 100;
  const readings = new Set(vendor);
  return [...vendor, ...sessions].filter(r => !r.reset || r.at < r.reset).sort(byTime).map(row => {
    if (reset !== null && row.at >= reset) { reset = null; left = 100; }
    if (readings.has(row) && row.reset !== null) reset = row.reset;
    left = Math.min(left, row.left);
    return { at: row.at, left, reset };
  });
}

function timeline(rows: Sample[], now: number) {
  const events: (Sample & { step?: boolean; gap?: Segment["kind"] })[] = [];
  let previous: Sample | undefined;
  for (const row of [...rows].filter(r => r.at <= now && r.left >= 0 && r.left <= 100 &&
    (r.reset === null || r.reset >= r.at)).sort(byTime)) {
    if (previous?.reset && previous.reset <= row.at) {
      events.push({ at: previous.reset, reset: null, left: 100, step: true,
        gap: row.at - previous.at > 2 * H ? "unknown" : "read" });
    }
    const last = events.at(-1);
    const gap = last && row.at - last.at > 2 * H
      ? last.left === row.left && !last.step ? "same" : "unknown" : "read";
    events.push({ ...row, gap });
    previous = row;
  }
  if (previous?.reset && previous.reset <= now) {
    events.push({ at: previous.reset, reset: previous.reset + WEEK, left: 100, step: true,
      gap: previous.left === 0 ? "same" : "unknown" });
    if (previous.left === 0 && previous.reset < now)
      events.push({ at: now, reset: previous.reset + WEEK, left: 100, gap: "same" });
  } else if (previous?.left === 0 && previous.reset && previous.at < now)
    events.push({ ...previous, at: now, gap: "same" });
  return events;
}

export function history(series: Series[], now: number) {
  const levels = new Map<string, number>(), past: Segment[] = [];
  const events = series.flatMap(s => timeline(s.rows, now).map((e,i,rows) =>
    ({ ...e, account: s.account, since: rows[i-1]?.at ?? e.at }))).sort(byTime);
  const day = { hours: 0, used: 0 }, week = { hours: 0, used: 0 };
  let last: Point | undefined;
  const append = (kind: Segment["kind"], p: Point) => {
    const segment = past.at(-1);
    if (segment?.kind === kind) segment.pts.push(p);
    else past.push({ kind, pts: last && last[0] >= now - 96 * H ? [last, p] : [p] });
  };
  for (const e of events) {
    const old = levels.get(e.account);
    levels.set(e.account, e.left);
    if (levels.size !== series.length) continue;
    const sum = [...levels.values()].reduce((a,b) => a + b, 0);
    const before = sum - e.left + (old ?? e.left);
    if (last) {
      for (const [bucket, span] of [[day, 24 * H], [week, WEEK]] as const) {
        if (last[1] > 0) bucket.hours += Math.max(0, e.at - Math.max(last[0], now - span)) / H;
        // Another account's intervening reads do not shorten this account's sample interval.
        if (!e.step && e.at > now - span) {
          const fraction = e.since < now - span ? (e.at - now + span) / (e.at - e.since) : 1;
          bucket.used += Math.max(0, before - sum) * fraction;
        }
      }
    }
    if (e.at >= now - 96 * H) {
      if (last && last[0] < now - 96 * H && (e.gap === "same" || e.step && old === 0)) {
        last = [now - 96 * H, last[1]];
        past.push({ kind: "same", pts: [last] });
      }
      if (e.step) {
        append(e.gap ?? "read", [e.at, before]);
        last = [e.at, before];
        append("read", [e.at, sum]);
      } else append(e.gap ?? "read", [e.at, sum]);
    }
    last = [e.at, sum];
  }
  const basis = day.hours >= 6 ? day : week;
  return { past, burn: { basis_h: basis.hours, per_h: basis.hours ? basis.used / basis.hours : 0 } };
}

export function limit(id: string, label: string, series: Series[], now: number, mode?: string, short?: Short) {
  const accounts = series.flatMap(s => {
    const latest = timeline(s.rows, now).at(-1);
    return latest ? [{ account: s.account, cool: s.cool, left: latest.left, reset: latest.reset }] : [];
  });
  const complete = accounts.length === series.length && accounts.length > 0;
  const { past, burn } = history(series, now);
  const read_at = complete ? Math.min(...series.map(s => s.rows.reduce((t,r) => r.at <= now ? Math.max(t,r.at) : t, 0))) : null;
  return { id, label, capacity: 100 * series.length, read_at, past, burn: complete ? burn : null,
    ...project(complete ? accounts : [], now, burn.per_h, mode, short) };
}
