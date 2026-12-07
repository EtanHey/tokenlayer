import { israelClock } from "../../src/dashboard/israel-time";
import { recentDay } from "../support/recent-day";
import { describe, expect, test } from "bun:test";
import { agents, duration, labeller, meter, outlook, pace, paceSQL, paceRowsWithin, PACE_ROW_BOUND, PACE_LOOKBACKS, samplesFrom, shortLabel, spend, resetGain, history, type Quota }
  from "../../src/dashboard/overview";

const MIN = 60_000, HOUR = 3_600_000;
const now = Date.parse(recentDay() + "T08:00:00Z"); // Mon 10:00 IST
const q = (u: number | null, observedAgoMin: number, resetInH: number, status = "allowed"): Quota => ({
  utilization: u, status, reset: String(Math.floor((now + resetInH * HOUR) / 1000)),
  observed_at: new Date(now - observedAgoMin * MIN).toISOString(),
});

describe("meter: every reading says when it was read", () => {
  test("fresh reading", () => {
    const m = meter(q(0.62, 2, 30), now);
    expect([m.state, m.pct, m.words]).toEqual(["fresh", 62, "Read 2 min ago"]);
  });
  test("a reading older than 10 min is out of date, in words", () => {
    const m = meter(q(0.62, 125, 30), now);
    expect(m.state).toBe("stale");
    expect(m.pct).toBe(62);
    expect(m.words).toBe("Last read 2 h 5 min ago. It may be out of date");
  });
  test("an old meter is held only with zero relevant hub requests and a future reset", () => {
    const old = q(.04, 480, 30);
    const held = meter(old, now, { requests: 0, model: "Fable" });
    expect(held.state).toBe("held");
    expect(held.pct).toBe(4);
    expect(held.words).toBe(`Unchanged since ${israelClock(new Date(now - 8 * HOUR))}: no Fable request has gone through tokenlayer to this account since then`);
    expect(meter(old, now, { requests: 3, model: "Fable" }).state).toBe("stale");
    expect(meter(old, now, { requests: null, model: "Fable" }).state).toBe("stale");
    expect(meter(q(.04, 480, -1), now, { requests: 0, model: "Fable" }).state).toBe("inferred-full");
    expect(meter(q(.04, 2, 30), now, { requests: 0, model: "Fable" }).state).toBe("fresh");
    expect(meter({...old, reset: null}, now, { requests: 0, model: "Fable" }).state).toBe("stale");
    expect(meter(old, now, { requests: 0, model: "Claude" }).words).toContain("no Claude request");
  });
  // 29 Nov: the board showed a capped account at 100% after its reset had already refilled it.
  test("no reading since its reset: never a stale 100%", () => {
    const m = meter(q(1, 300, -2, "rejected"), now);
    expect(m.state).toBe("inferred-full");
    expect(m.pct).toBe(0);
    expect(m.words).toBe(`Full · inferred from its reset at ${israelClock(new Date(now - 2 * HOUR))}`);
  });
  test("no reading at all", () => {
    const m = meter({ utilization: null, status: "unknown", reset: null, observed_at: null }, now);
    expect([m.state, m.pct, m.words]).toEqual(["none", null, "No reading yet"]);
  });
});

describe("pace and outlook: linear over the last hour of hub readings", () => {
  const reset = Math.floor((now + 50 * HOUR) / 1000) * 1000;
  const s = (agoMin: number, pct: number, r = reset) => ({ at: now - agoMin * MIN, pct, reset: r });

  test("runs out before its reset: says when, and how long before the reset", () => {
    const m = meter(q(0.6, 0, 50), now);
    const p = pace([s(60, 50), s(30, 55)], m, now, 1); // 50 → 60 over 60 min = 10 points an hour
    expect(p.per_hour).toBe(10);
    expect(p.readings).toBe(3);
    expect(p.empty_at).toBe(new Date(now + 4 * HOUR).toISOString()); // 40% left at 10% an hour
    expect(p.words).toBe("Using 10% an hour over the last 60 min (3 readings)");
    const o = outlook(m, p, now);
    expect(o.kind).toBe("runs-out");
    expect(o.words).toBe(`Runs out ${israelClock(new Date(now + 4 * HOUR))} at this pace, 46 h before its reset (${israelClock(new Date(now + 50 * HOUR))})`);
  });
  test("lasts until its reset: says how full it will be then", () => {
    const m = meter(q(0.2, 0, 50), now);
    const p = pace([s(60, 19)], m, now, 1);
    const o = outlook(m, p, now);
    expect(o.kind).toBe("lasts");
    expect(o.at_reset_pct).toBe(70);
    expect(o.words).toBe(`Lasts until its reset (${israelClock(new Date(now + 50 * HOUR))}) at this pace, about 70% used by then`);
  });
  test("without enough readings there is no pace, and the page says why", () => {
    const m = meter(q(0.2, 0, 50), now);
    const p = pace([s(5, 19)], m, now, 1);
    expect(p.per_hour).toBeNull();
    expect(p.words).toBe("Not enough readings in the last 60 min to tell the pace (needs 15 min, has 5 min)");
    expect(outlook(m, p, now).kind).toBe("unknown");
  });
  test("without a reading since its reset there is no pace and no projection", () => {
    const m = meter(q(1, 300, -2, "rejected"), now);
    const p = pace([s(50, 90, now - 2 * HOUR), s(20, 99, now - 2 * HOUR)], m, now, 1);
    expect([p.per_hour, p.empty_at]).toEqual([null, null]);
    expect(outlook(m, p, now)).toEqual({ kind: "full", at_reset_pct: null, words: `Full; resets ${israelClock(new Date(now - 2 * HOUR + 168 * HOUR))} (inferred)` });
  });
  test("a reset inside the hour restarts the line; readings before it never count", () => {
    const m = meter(q(0.04, 0, 168), now);
    const fresh = Math.floor((now + 168 * HOUR) / 1000) * 1000;
    const p = pace([s(55, 97, now - MIN), s(40, 99, now - MIN), s(30, 1, fresh), s(15, 2, fresh)], m, now, 1);
    expect(p.readings).toBe(3);
    expect(p.per_hour).toBe(6); // 1 → 4 over the 30 min since the reset
  });
  test("flat use is not a projection", () => {
    const m = meter(q(0.3, 0, 50), now);
    const p = pace([s(40, 30)], m, now, 1);
    expect([p.per_hour, p.empty_at]).toEqual([0, null]);
    expect(outlook(m, p, now).kind).toBe("lasts");
  });
  test("a used-up account comes back at its reset", () => {
    const m = meter(q(1, 1, 5, "rejected"), now);
    expect(outlook(m, pace([], m, now, 1), now).words).toBe(`Used up. It comes back at its reset, ${israelClock(new Date(now + 5 * HOUR))}`);
  });
});

describe("long lookbacks: the pace says how much history it really used", () => {
  const s = (agoH: number, pct: number, r: number) => ({ at: now - agoH * HOUR, pct, reset: r });
  const next = Math.floor((now + 127 * HOUR) / 1000) * 1000, last = next - 168 * HOUR;
  test("a 7 d lookback that crosses a reset uses only the readings since it, and says so", () => {
    const m = meter(q(0.41, 0, 127), now);
    const p = pace([s(150, 80, last), s(100, 95, last), s(40, 1, next), s(20, 21, next)], m, now, 168);
    expect(p.lookback_hours).toBe(168);
    expect(p.per_hour).toBe(1); // 1 -> 41 over the 40 h since the reset, never the 150 h before it
    expect(p.cut).toBe("reset");
    expect(p.since).toBe(new Date(now - 40 * HOUR).toISOString());
    expect(p.span_min).toBe(40 * 60);
    expect(p.words).toBe("Using 1% an hour over the last 40 h, since its reset (3 readings)");
    expect(p.window).toBe("straight line through the last 7 days of hub readings");
  });
  test("readings that begin inside the lookback are named, never stretched to the full 7 d", () => {
    const m = meter(q(0.3, 0, 127), now);
    const p = pace([s(30, 10, next), s(10, 20, next)], m, now, 168);
    expect(p.cut).toBeNull();
    expect(p.data_from).toBe(new Date(now - 30 * HOUR).toISOString());
    expect(p.span_min).toBe(30 * 60);
    expect(p.per_hour).toBeCloseTo(0.7, 5);
  });
  test("a run's ends carry how many readings they stand for: the count and rate equal every reading's", () => {
    const m = meter(q(0.3, 0, 127), now);
    const every = [s(30, 10, next), s(25, 10, next), s(20, 10, next), s(15, 10, next), s(10, 20, next)];
    const ends = [s(30, 10, next), { ...s(15, 10, next), n: 3 }, s(10, 20, next)];
    expect(pace(ends, m, now, 168)).toEqual(pace(every, m, now, 168));
    expect(pace(ends, m, now, 168).readings).toBe(6); // five stored readings and the live one
    const rows = [{ credential: "c", window: "weekly", at: now - HOUR, u: "0.1", reset: String(next / 1000), n: "4" }];
    expect(samplesFrom(rows, "c", "weekly")[0].n).toBe(4);
    expect("n" in samplesFrom(rows.map(({ n, ...r }) => r), "c", "weekly")[0]).toBe(false);
  });
  test("a live reading at a stored run reading's timestamp is counted once; at an empty timestamp it is added", () => {
    // R2 review and lead replay: 20% at -5/-4/-3/-2 h, then 21%. The 7 d read splits runs at each live reading's
    // timestamp (paceSQL marks), so these rows mirror its output: whether a reading was stored there is data, not a guess.
    const r = Math.floor((now + 6 * HOUR) / 1000) * 1000, at = (h: number, pct: number) => ({ at: now - h * HOUR, pct, reset: r });
    const every = [at(5, 20), at(4, 20), at(3, 20), at(2, 20), at(0.01, 21)];
    const reduce = (rows: typeof every, mark: number) => {
      const out: (typeof every[0] & { n: number })[] = [];
      for (let i = 0; i < rows.length;) {
        let j = i + 1;
        while (j < rows.length && rows[j].pct === rows[i].pct && rows[j].reset === rows[i].reset && rows[j].at !== mark && rows[j - 1].at !== mark) j++;
        out.push({ ...rows[i], n: 1 });
        if (j - i > 1) out.push({ ...rows[j - 1], n: j - i - 1 });
        i = j;
      }
      return out;
    };
    const live = (h: number, u: number) => meter({ utilization: u, status: "allowed", reset: String(r / 1000), observed_at: new Date(now - h * HOUR).toISOString() }, now);
    // Present: the -3 h reading is stored, so it is its own row and the live reading is not added again.
    const present = live(3, 0.2);
    expect(reduce(every, now - 3 * HOUR).some(x => x.at === now - 3 * HOUR)).toBe(true);
    expect(pace(reduce(every, now - 3 * HOUR), present, now, 168)).toEqual(pace(every, present, now, 168));
    expect(pace(reduce(every, now - 3 * HOUR), present, now, 168).readings).toBe(5);
    // Absent, same value: nothing was stored at -3.5 h, so it is a sixth reading, as every reading counts it.
    const absent = live(3.5, 0.2);
    expect(pace(reduce(every, now - 3.5 * HOUR), absent, now, 168)).toEqual(pace(every, absent, now, 168));
    expect(pace(reduce(every, now - 3.5 * HOUR), absent, now, 168).readings).toBe(6);
    // Absent, differing value: also added.
    const other = live(3.5, 0.21);
    expect(pace(reduce(every, now - 3.5 * HOUR), other, now, 168)).toEqual(pace(every, other, now, 168));
    expect(pace(reduce(every, now - 3.5 * HOUR), other, now, 168).readings).toBe(6);
  });
  test("the 7 d read splits runs at each live reading's timestamp, and refuses a malformed mark", () => {
    const observedAt = Date.now();
    const sql = paceSQL(168, [{ credential: "0123456789abcdef", weekly: observedAt, fable: null }]);
    expect(sql).toContain(`('0123456789abcdef', 'weekly', toInt64(${observedAt}))`);
    expect(sql).not.toContain("'fable', toInt64");
    expect(sql).toContain("OR mark = 1 OR lagInFrame(mark) OVER s = 1");
    expect(paceSQL(168)).toContain("toUInt8(0) AS mark");
    expect(() => paceSQL(168, [{ credential: "x' OR 1=1", weekly: 1, fable: null }])).toThrow("Invalid pace mark");
    expect(() => paceSQL(168, [{ credential: "0123456789abcdef", weekly: 1.5, fable: null }])).toThrow("Invalid pace mark");
    expect(paceSQL(3, [{ credential: "0123456789abcdef", weekly: 1, fable: null }])).not.toContain("mark");
  });
  test("a 7 d read that reached its bound is an error, never a shorter week", () => {
    expect(() => paceRowsWithin(new Array(PACE_ROW_BOUND + 1), 168)).toThrow("bound");
    expect(paceRowsWithin(new Array(PACE_ROW_BOUND), 168).length).toBe(PACE_ROW_BOUND);
    expect(paceRowsWithin(new Array(PACE_ROW_BOUND + 1), 3).length).toBe(PACE_ROW_BOUND + 1); // short reads have no bound
  });
  test("a short lookback keeps its words", () => {
    const m = meter(q(0.6, 0, 50), now);
    const p = pace([{ at: now - 60 * MIN, pct: 50, reset: next }], m, now, 1);
    expect(p.window).toBe("straight line through the last 60 min of hub readings");
    expect(p.lookback_hours).toBe(1);
  });
  test("every lookback the page offers is a query; others are refused", () => {
    for (const h of [1, 3, 6, 24, 168]) expect(paceSQL(h)).toContain(`INTERVAL ${h} HOUR`);
    // A week is sent as the ends of each run of identical readings (never sampled by time), bounded one past the bound.
    expect(paceSQL(168)).not.toContain("toStartOfMinute");
    expect(paceSQL(168)).toContain("lagInFrame(u)");
    expect(paceSQL(168)).toContain(`LIMIT ${PACE_ROW_BOUND + 1}`);
    expect(paceSQL(3)).not.toContain("LIMIT");
    for (const h of [2, 48, 720]) expect(() => paceSQL(h)).toThrow();
    expect(PACE_LOOKBACKS).toEqual({ "1h": 1, "3h": 3, "6h": 6, "24h": 24, "7d": 168 });
  });
});

describe("agents per Mac", () => {
  test("a Mac with no heartbeat is never shown as a quiet 0", () => {
    const view = agents({ now, current: [{ machine: "m1", running_now: "3", last_hour: "5", last_event: now - MIN }],
      beats: [{ machine: "m1", last_beat: now - 30_000, result: "ok", error_class: "" }],
      hourly: [{ machine: "m1", hour: Math.floor(now / HOUR) * 3600 - 3600, agents: "4" },
        { machine: "m1", hour: Math.floor(now / HOUR) * 3600 - 200 * 3600, agents: "9" }] });
    const [m1, m4] = view;
    expect([m1!.running_now, m1!.last_hour, m1!.heartbeat_age_s, m1!.stale]).toEqual([3, 5, 30, false]);
    expect(m1!.words).toBe("The M1's sender reported just now");
    expect(m1!.hours).toHaveLength(168);
    expect(m1!.hours.at(-2)).toBe(4);
    expect(m1!.peak).toBe(4); // the 200 h old row is outside the week
    expect([m4!.running_now, m4!.heartbeat_age_s, m4!.stale]).toEqual([0, null, true]);
    expect(m4!.words).toBe("The M4's sender hasn't reported in the last day; these counts may be low");
  });
  test("a failing shipper is called out", () => {
    const [m1] = agents({ now, current: [], hourly: [],
      beats: [{ machine: "m1", last_beat: now - 30_000, result: "error", error_class: "clickhouse_unreachable" }] });
    expect(m1!.stale).toBe(true);
    expect(m1!.words).toBe("The M1's sender is running but its last report failed (clickhouse_unreachable); these counts may be low");
  });
  test("no status beat but sessions arriving: said as such, not 'may be low'", () => {
    const [m1] = agents({ now, current: [{ machine: "m1", running_now: "11", last_hour: "25", last_event: now - MIN }], hourly: [], beats: [] });
    expect(m1!.words).toBe("The M1's sender sent no status check in the last day, but its sessions are arriving (newest 1 min ago)");
  });
  test("a sender that stopped says since when, in plain words (orc #9)", () => {
    const [m1] = agents({ now, current: [], hourly: [], beats: [{ machine: "m1", last_beat: now - 40 * MIN, result: "ok", error_class: "" }] });
    expect(m1!.words).toMatch(/^The M1's sender hasn't reported since .+ \(asleep, offline or stopped\); these counts may be low$/);
    for (const w of [m1!.words]) expect(w).not.toMatch(/ship|heartbeat|credential|\bhub\b|lane|partition/i);
  });
});

describe("small words", () => {
  test("short labels hide the mailbox on a custom domain and the domain on webmail", () => {
    expect(shortLabel("someone@example.net")).toBe("example.net");
    expect(shortLabel("person@example.org")).toBe("example.org");
    expect(labeller(["a@example.com", "a@example.com"])("a@example.com")).toBe("example.com (1)");
  });
  test("durations", () => {
    expect([duration(3 * MIN), duration(5 * HOUR + 10 * MIN), duration(67 * HOUR)]).toEqual(["3 min", "5 h 10 min", "2 d 19 h"]);
  });
  test("spend says how fresh the request records are", () => {
    const s = spend([{ project: "golems", requests: "2", tokens: "300", fable_tokens: "200", newest: now - 20 * MIN }], now);
    expect([s.total, s.stale, s.words]).toEqual([300, true, "Newest request 20 min ago: request records may have stopped arriving"]);
    expect(spend([], now).words).toBe("No requests recorded this week");
  });
});


test("burn supports 1h, 3h and 6h and reset gain uses the same line", () => {
  const m = meter(q(0.6, 0, 2), now);
  const samples = [6, 3, 1, 0].map(h => ({at: now - h * HOUR, pct: 60 - h * 5, reset: now + 2 * HOUR}));
  for (const window of [1, 3, 6]) {
    const p = pace(samples, m, now, window);
    expect(p.span_min).toBe(window * 60);
    expect(p.per_hour).toBe(5);
    expect(resetGain(m, p, now)).toEqual({at: m.reset_at, pct: 70, projected: true});
    expect(outlook(m, p, now).kind).toBe("lasts");
  }
  const missing = meter(q(1, 300, -2), now);
  expect(resetGain(missing, pace([], missing, now), now).pct).toBe(0);
});
test("history retains readings on both sides of a reset in the same hour", () => {
  const rows = history([{credential: "a", hour: now - HOUR, read_at: now - HOUR, reset: (now + HOUR) / 1000, u: 1},
    {credential: "a", hour: now, read_at: now, reset: (now + 168 * HOUR) / 1000, u: 0.1}]);
  expect(rows.map(r => [r.pct, r.reset_point])).toEqual([[100, false], [10, true]]);
});

// C-231: aged readings must use one projection clock in both reset fields.
test("reset gain and at-reset percentage agree for a one-hour-old reading", () => {
  const m = meter(q(0.5, 60, 2), now);
  const p = pace([{at: now - 2 * HOUR, pct: 40, reset: now + 2 * HOUR}], m, now);
  expect(p.per_hour).toBe(10);
  expect(resetGain(m, p, now).pct).toBe(80);
  expect(outlook(m, p, now).at_reset_pct).toBe(80);
});

// W1: the heyman.net chart draws a recorded Fable line, so history carries the Fable meter beside the weekly one.
test("history carries the Fable meter when the hour has one, and null when it does not", () => {
  const rows = history([{credential: "a", hour: now - HOUR, read_at: now - HOUR, reset: (now + HOUR) / 1000, u: 0.5, fu: 0.25},
    {credential: "a", hour: now, read_at: now, reset: (now + HOUR) / 1000, u: 0.6, fu: null}]);
  expect(rows.map(r => [r.pct, r.fable_pct])).toEqual([[50, 25], [60, null]]);
});

// W1 (R-231 N3): overlapping requests interleave 13% and 14% at each 1% tick. A one-point dip is header noise,
// not a reset, so it must not restart the line; a real reset or a drop of two points or more still does.
test("pace survives one-point interleaving at a tick and still restarts on a real drop", () => {
  const m = meter(q(0.14, 0, 100), now);
  const reset = now + 100 * HOUR;
  const s: {at: number; pct: number; reset: number}[] = [];
  for (let i = 0; i <= 90; i += 5) {
    const base = 8 + Math.floor(i / 15); // +1 point every 15 min: 4% an hour
    s.push({at: now - (90 - i) * MIN, pct: base, reset});
    if (i % 15 === 0 && i > 0) s.push({at: now - (90 - i) * MIN + 30_000, pct: base - 1, reset}); // the dip
  }
  const p = pace(s, m, now);
  expect(p.per_hour).toBe(4);
  const dropped = pace([...s.filter(x => x.at < now - 30 * MIN), {at: now - 29 * MIN, pct: 5, reset}, {at: now - 10 * MIN, pct: 6, reset}],
    meter(q(0.06, 10, 100), now), now);
  expect(dropped.span_min).toBeLessThan(30); // a 6-point drop restarts the line
});
