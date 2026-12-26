import { expect, test } from "bun:test";
import { H, WEEK, project } from "../../src/limits/project";
import { codex, history, limit, type Sample } from "../../src/limits/history";

const now = 500 * H;
const at = (h: number) => now + h * H;
const a = (left: number, h: number | null, account = "a") => ({ account, left, reset: h === null ? null : at(h) });
const row = (h: number, left: number, reset: number | null = 10): Sample => ({ at: at(h), left, reset: reset === null ? null : at(reset) });
const series = (...rows: Sample[]) => ({ account: "a", rows });

test("Saturday 17:00, one empty, first refill Sunday 04:00 and empty Tuesday 16:09", () => {
  const result = project([a(85,148), a(0,11,"b")], now, 2.6, "partition");
  expect(result.future.slice(1,3).map(([t,v]) => [t, Math.round(v)])).toEqual([[at(11),56],[at(11),156]]);
  expect(result.future[3]![1]).toBeCloseTo(100);
  expect(Math.floor((result.future[3]![0]-now)*60/H)).toBe(32*60+41);
  expect(Math.round((result.empty_at!-now)*60/H)).toBe(71*60+9);
  expect(result.resets[1]).toEqual({ account: "a", t: at(148), gain: 100 });
});
test("both have room, Monday 04:00 reorders the pool, Friday 21:00 restores 167", () => {
  const pool = [a(80,148), a(40,35,"b")];
  const result = project(pool, now, 1);
  expect(result.empty_at).toBeNull();
  expect(result.future.slice(1,6)).toEqual([[at(35),85],[at(35),180],[at(115),100],[at(148),67],[at(148),167]]);
  expect(result.resets[0]!.gain).toBe(95);
  expect(project(pool, now, 1, "off").resets[0]!.gain).toBe(60);
  expect(project(pool, now, 1, "partition").each[1]!.serving).toBeTrue();
});
test("both empty, Sunday and Tuesday resets, repeats in the second week", () => {
  const result = project([a(0,76),a(0,11,"b")], now, 4);
  expect(result.empty_at).toBe(now);
  expect(result.future.slice(0,7)).toEqual([[now,0],[at(11),0],[at(11),100],[at(36),0],[at(76),0],[at(76),100],[at(101),0]]);
  expect(result.resets[2]!.t).toBe(at(11)+WEEK);
  expect(result.future.at(-1)![0]).toBe(at(240));
});
test("reset now, simultaneous resets, cooldown, unknown reset", () => {
  const fresh = project([a(0,0),a(40,0,"b")], now, 2);
  expect(fresh.left).toBe(200);
  expect(fresh.empty_at).toBe(at(100));
  expect(fresh.resets.map(r => r.gain)).toEqual([100,60,100,100]);
  const cool = project([{ ...a(50,10), cool: at(2) }, a(80,20,"b")], now, 2);
  expect(cool.each[1]!.serving).toBeTrue();
  expect(cool.resets[0]!.gain).toBe(66);
  expect(project([a(90,null)],now,1).future).toEqual([[now,90]]);
});
test("one account, five-hour hold, partial budget and moving unused window", () => {
  const gemini = [a(29.4, 8)];
  const held = project(gemini, now, 12, undefined, { left: 0, reset: at(2), share: 26 });
  expect(held.hold).toEqual({ until: at(2), left: 29.4 });
  expect(held.future[1]).toEqual([at(2),29.4]);
  expect(held.empty_at).toBeCloseTo(at(2+29.4/5.2));
  const idle = project([a(80,5)],now,15,undefined,{ left: 100, reset: at(4.99), share: 50 });
  expect(idle.hold).toBeNull();
  expect(idle.unused_at_reset).toEqual({ t: at(5), left: 30 });
  const partial = project([a(80,5)],now,15,undefined,{ left: 10, reset: at(4), share: 50 });
  expect(partial.future.slice(1,3)).toEqual([[at(.5),75],[at(4),75]]);
});
test("Codex joins suppress one point of jitter and break a gap on reset", () => {
  const rows = codex([row(-15,40,-5),row(-1,90)], [row(-14,41,null),row(-10,40,null),row(-4,95,null)]);
  expect(rows.map(r => r.left)).toEqual([40,40,40,95,90]);
  const { past } = history([series(...rows)],now);
  expect(past.some(s => s.kind === "same")).toBeTrue();
  expect(past.some(s => s.kind === "unknown")).toBeTrue();
  expect(past.some(s => s.pts.some(([t,v]) => t === at(-5) && v === 100))).toBeTrue();
});
test("no readings, empty hours, fallback and the 24 hour cutoff", () => {
  expect(limit("weekly","All",[series()],now).left).toBeNull();
  expect(history([],now).burn.per_h).toBe(0);
  const rows = series(row(-34,40,-4),row(-30,0,-4),row(0,92));
  expect(history([rows],now).burn).toEqual({ basis_h: 8, per_h: 6 });
  expect(history([series(row(-36,80),row(-24,48),row(0,0))],now).burn).toEqual({ basis_h: 24, per_h: 2 });
  expect(history([series(row(-10,0),row(0,0))],now).burn).toEqual({ basis_h: 0, per_h: 0 });
});
test("a silent used-up account stays empty until reset then contributes 100", () => {
  const result = limit("weekly","All",[series(row(-104,0,-3))],now);
  expect(result.left).toBe(100);
  expect(result.read_at).toBe(at(-104));
  expect(result.past[0]!.pts).toEqual([[at(-96),0],[at(-3),0]]);
  expect(result.past.at(-1)!.pts.at(-1)).toEqual([now,100]);
});
test("pool demand includes another account while one is empty", () => {
  const busy = { account: "b", rows: [row(-24,60),row(-12,36),row(0,12)] };
  expect(history([series(row(-24,0)),busy],now).burn).toEqual({ basis_h: 24, per_h: 2 });
});

test("each account keeps its observation, but empty accounts do not age the pool", () => {
  const result = limit("weekly","All",[series(row(-20,0)), { account: "b", rows: [row(-1,50)] }],now);
  expect(result.read_at).toBe(at(-1));
  expect(result.each.map(a => a.read_at)).toEqual([at(-20),at(-1)]);
});
test("reset markers distinguish a saved reset from a scheduled refill", () => {
  const result = history([{ ...series(row(-10,10),row(-6,95,-2),row(-1,99)), saved: [at(-7)] }],now);
  expect(result.past_resets).toEqual([
    { account: "a", t: at(-6), gain: 90, used_saved: true },
    { account: "a", t: at(-2), gain: 5, used_saved: false }
  ]);
});
test("Antigravity excludes the union of short holds and weekly exhaustion", () => {
  const weekly = series(row(-24,60,-8),row(-10,0,-8),row(0,80));
  const short = [row(-16,0,-12),row(-15,0,-12),row(-10,0,-7)];
  expect(history([weekly],now,short).burn).toEqual({ basis_h: 17, per_h: 80/17 });
});
test("a Fable reset during the all-model block cannot release capacity early", () => {
  const result = project([{ ...a(60,2), blockedUntil: at(4) }],now,2);
  expect(result.each[0]).toMatchObject({ blocked_by: "all", left: 0, serving: false });
  expect(result.future.filter(p => p[0] < at(4)).every(p => p[1] === 0)).toBeTrue();
  expect(result.future).toContainEqual([at(4),100]);
});
test("Fable counts only its own use over hours with both allowances", () => {
  const all = series(row(-24,80,-4),row(-10,0,-4),row(0,50));
  const fable = { ...series(row(-24,80),row(0,44)), all };
  expect(history([fable],now).burn).toEqual({ basis_h: 18, per_h: 2 });
});

test("Codex starts a new cycle on a later reset, ignoring minute jitter", () => {
  const rows = codex([row(-3,5),row(-2,6,10+1/60),row(-1,99,160)],[]);
  expect(rows.map(r => r.left)).toEqual([5,5,99]);
});
test("sessions before the first vendor anchor cannot poison its cycle", () => {
  expect(codex([row(-2,98),row(-1,60)], [row(-3,8,null)]).at(-1)!.left).toBe(60);
});
test("session summaries in the reset minute cannot import the prior high", () => {
  const sessions = [row(-1+1/120,1,null),row(0,84,null)];
  expect(codex([row(-2,2),row(-1,99,150)],sessions).at(-1)!.left).toBe(84);
});
test("scheduled reset between session readings drops the entire crossing minute", () => {
  const sessions = [row(-1+1/120,1,null),row(0,84,null)];
  expect(codex([row(-2,2,-1),row(-.5,99,150)],sessions).at(-1)!.left).toBe(84);
});
test("delayed detection labels the observed rise once and cannot invent a second reset", () => {
  const rows = series(row(-5,10),row(-4,99),row(-2,98));
  expect(history([{ ...rows, saved: [at(-3)] }],now).past_resets)
    .toEqual([{ account: "a", t: at(-4), gain: 90, used_saved: true }]);
});
test("unconfirmed early refills show up even when the reset clock changes", () => {
  const result = history([series(row(-8,1),row(-7,99),row(-4,1),row(-3,100,140))],now);
  expect(result.past_resets.map(r => [r.gain,r.used_saved])).toEqual([[99,false],[99,false]]);
});
test("stale resets roll by whole weeks in both the builder and direct projection", () => {
  const result = limit("weekly","All",[series(row(-300,0,-200))],now);
  expect(result.each[0]!.reset).toBe(at(136));
});
test("an idle account cannot stop the whole projection", () => {
  const result = project([a(0,-200),a(60,5,"b")],now,1);
  expect(result.each[0]!.reset).toBe(at(136));
  expect(result.future.at(-1)![0]).toBe(at(240));
});
test("an exhausted gap is known right up to the refill", () => {
  const result = history([series(row(-20,0,-5),row(-1,90))],now);
  expect(result.past.find(s => s.kind === "same")?.pts).toEqual([[at(-20),0],[at(-5),0]]);
});
test("a one-point rebound doesn't count the same demand twice", () => {
  const rows = [44,43,44,43,44,43].map((left,i) => row(i-5,left));
  expect(history([series(...rows)],now).burn.per_h).toBeCloseTo(1/5);
});
