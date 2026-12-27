// What the Claude routing page (route.js) says and when, without a browser: the card's words, who served in the past, the
// moments ahead, the question before the switch, and which answers it refuses. Over the real answer of the invented hub.
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { routingDashboard, SATURDAY, type SceneName } from "./fixtures/routing";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, URLSearchParams });
runInContext(readFileSync("src/dashboard/route.js", "utf8"), context);
const R = context.TLRoute;
const MIN = 60_000, H = 60 * MIN, NOW = SATURDAY + 37 * MIN; // the fixtures' Saturday, 17:37 in Israel
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x)); // values of the other context have other prototypes

const real = Date.now, open: { close(): void }[] = [];
afterEach(() => { Date.now = real; for (const d of open.splice(0)) d.close(); });
async function answer(scene: SceneName) {
  Date.now = () => NOW;
  const d = routingDashboard({ scene });
  open.push(d);
  return R.usable(await d.settled());
}
const cards = (a: any, now = NOW) => plain(a.accounts.map((c: any) => { const f = R.facts(a, c, now); return [[f.big, f.unit].filter(Boolean).join(" "), [f.strong, f.rest].filter(Boolean).join(", "), f.fable]; }));

test("each card says in a few words what its account does, in every state", async () => {
  const want: Partial<Record<SceneName, string[][]>> = {
    usual: [["24% left", "Serving now, its week ends first", "Fable 41% left"], ["96% left", "Next, about Sun 16:00", "Fable 98% left"]],
    first: [["0% left", "Empty now, back Mon 00:55", "Fable 18% left"], ["88% left", "Serving now, the other is empty", "Fable 98% left"]],
    empty: [["0% left", "Empty now, back Sun 04:37", "Fable 41% left"], ["0% left", "Empty now, back Tue 04:37", "Fable 12% left"]],
    one: [["24% left", "Serving now, the only account", "Fable 41% left"]],
    off: [["24% left", "Serving now, the hub's own order", "Fable 41% left"], ["96% left", "Next, about Sun 16:00", "Fable 98% left"]],
    split: [["24% left", "Serving Fable now", "Fable 41% left"], ["96% left", "Serving Opus, Sonnet now", "Fable 98% left"]],
    unread: [["24% left", "Serving now, its week ends first", "Fable 41% left"], ["No reading", "Waiting", ""]],
    paused: [["24% left", "Paused until 20:37", "Fable 41% left"], ["96% left", "Serving now, the other is paused", "Fable 98% left"]],
    five: [["24% left", "Paused until 20:07, 5-hour limit", "Fable 41% left"], ["96% left", "Serving now, the other is paused", "Fable 98% left"]],
    fable: [["24% left", "Serving Opus, Sonnet now", "Fable empty, back Mon 00:55"], ["96% left", "Serving Fable now", "Fable 98% left"]],
    signedOut: [["24% left", "Serving now, the only account", "Fable 41% left"], ["No reading", "Signed out, on the hub", ""]],
    disabled: [["24% left", "Serving now, the only account", "Fable 41% left"], ["No reading", "Disabled, on the hub", ""]],
    /** The plan and the hub disagree: no time is said. */
    changing: [["24% left", "Next", "Fable 41% left"], ["96% left", "Serving now", "Fable 98% left"]],
  };
  for (const [scene, rows] of Object.entries(want)) expect([scene, cards(await answer(scene as SceneName))]).toEqual([scene, rows]);
});

test("what could not be read again is said with its time, and never as now", async () => {
  const a = await answer("usual");
  expect(cards(a, NOW + 20 * MIN)).toEqual([["24% left at 17:37", "Served at 17:37", "Fable 41% left"], ["96% left at 17:37", "waited at 17:37", "Fable 98% left"]]);
  // A pause that is over is no reason any more.
  const p = await answer("paused");
  p.order.at = NOW + 4 * H;
  expect(R.status(p, p.accounts[0], NOW + 4 * H).strong).not.toContain("Paused");
});

test("a time the hub named is the same on the card, over the chart and beside the hand", async () => {
  const a = await answer("paused"), [north, south] = a.accounts, at = north.plan[0][0];
  expect(R.about(at, NOW)).not.toBe(at); // rounded, it would say 21:00 beside "Paused until 20:37"
  expect([R.soonish(a, at, NOW), R.soonish(a, south.plan[0][1], NOW)]).toEqual(["20:37", "20:37"]);
});

test("the past: who served comes from the requests; nobody and not known are two things, and a fall proves neither", async () => {
  const a = await answer("usual"), [north, south] = a.accounts, at = (h: number) => NOW + h * H;
  expect([-10, -28.5, -50].map((h) => [R.servedAt(a, north, at(h)), R.servedAt(a, south, at(h))])).toEqual([["own", "other"], ["other", "own"], ["nobody", "nobody"]]);
  expect(plain(R.said(a, north, at(-10), NOW)).slice(1)).toEqual(["served"]);
  expect(plain(R.said(a, south, at(-10), NOW)).slice(1)).toEqual(["waited"]);
  const quiet = await answer("quiet"), fell = [at(-60), at(-54)].map((t) => R.valueAt(quiet.accounts[0].past[0].pts, t));
  expect(fell[0]).toBeGreaterThan(fell[1]!); // it fell, and still nobody is named
  expect(R.servedAt(quiet, quiet.accounts[0], at(-57))).toBe("unknown");
  const young = await answer("young");
  expect([-40, -10].map((h) => R.servedAt(young, young.accounts[0], at(h)))).toEqual(["unknown", "own"]);
  // Up to where the requests were read, and no further.
  const early = { ...a, served_at: at(-1), accounts: a.accounts.map((c: any) => ({ ...c, served: [] })) };
  expect([-0.5, -2].map((h) => R.servedAt(early, early.accounts[0], at(h)))).toEqual(["unknown", "nobody"]);
});

test("at Now the hand says what the card says, and a time without a reading has no number", async () => {
  for (const scene of ["usual", "first", "paused", "unread", "split"] as const) {
    const a = await answer(scene);
    for (const c of a.accounts) { const f = R.facts(a, c, NOW), said = plain(R.said(a, c, NOW, NOW)); expect(said[0]).toBe(f.big); expect(said[1] ?? "").toBe([f.strong, f.rest].filter(Boolean).join(", ")); }
  }
  const a = await answer("unread");
  expect(plain(R.said(a, a.accounts[1], NOW - 10 * H, NOW))).toEqual(["No reading", "waited"]);
  expect(plain(R.said(a, a.accounts[1], NOW + 10 * H, NOW))).toEqual(["Not known"]);
});

test("the moments ahead agree between the cards; nobody can serve only while both are empty", async () => {
  const words = async (scene: SceneName) => { const a = await answer(scene); return plain(a.accounts.map((c: any) => R.moments(a, c, NOW).map((m: any) => `${m.words} ${R.soonish(a, m.t, NOW)}`))); };
  expect(await words("usual")).toEqual([["Hands over Sun 16:00", "Back Mon 01:00"], ["Takes over Sun 16:00", "Hands over Thu 05:00", "Back Thu 05:00"]]);
  expect(await words("one")).toEqual([["Empty Sun 16:00", "Back Mon 01:00"]]);
  for (const scene of ["split", "pending", "unread"] as const) expect(await words(scene)).toEqual([[], []]);
  const a = await answer("empty"), [first] = plain(R.nobody(a, NOW + 240 * H));
  expect(first.map((t: number) => R.clock(t, NOW))).toEqual(["17:37", "Sun 04:37"]);
  expect(plain(R.nobody(await answer("usual"), NOW + 48 * H))).toEqual([]);
});

test("a list of this week or last week is that only until Monday 00:00; the others say when they were read", () => {
  let monday = Math.ceil(NOW / H) * H;
  while (R.clock(monday, NOW) !== "Mon 00:00") monday += H;
  for (const win of ["week", "lastweek"]) {
    expect([R.holds(win, monday - 1000, monday - 1), R.holds(win, monday - 1000, monday), R.holds(win, monday, monday + 6 * 24 * H), R.holds(win, monday - 8 * 24 * H, monday - 1000)]).toEqual([true, false, true, false]);
  }
  for (const win of ["3h", "24h", "30d"]) expect(R.holds(win, monday - 1000, monday)).toBe(true);
});

test("why there is no plan is said", async () => {
  for (const [scene, why] of [["usual", null], ["split", "No plan while both serve"], ["pending", "No plan: the order is not confirmed"], ["unread", "No plan: one account has no reading"]] as const)
    expect([scene, R.noPlan(await answer(scene))]).toEqual([scene, why]);
});

test("the order wears the name of the rule that runs, and the question before the switch keeps its words", async () => {
  const of = async (scene: SceneName) => { const { order } = await answer(scene), w = R.orderWords(order, NOW); return [w.name, w.state, w.since, w.press, R.question(order)]; };
  const off = "Every model will use both accounts at normal priority. ", on = "Everything will go to the account whose week resets first. When it runs out, the other takes over.";
  expect(await of("usual")).toEqual(["Soonest reset goes first", "On", "since Thu 18:01", "Turn off", off + "The account whose week resets first will no longer go first."]);
  expect(await of("off")).toEqual(["Soonest reset goes first", "Off", "since 14:37, both accounts serve every model", "Turn on", on]);
  expect(await of("split")).toEqual(["Fable split", "On", "since Thu 18:01, Fable goes to north.example", "Turn off", off + "Fable can use the other account’s weekly allowance too."]);
  expect((await of("pending")).slice(0, 4)).toEqual(["Soonest reset goes first", "Not confirmed", "", "Turn off"]);
  // Word for word what the page before this one asked.
  const old: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, URLSearchParams });
  for (const file of ["model-families.js", "span-picker.js", "routing.js"]) runInContext(readFileSync("src/dashboard/" + file, "utf8"), old);
  for (const on of [true, false]) for (const when of ["reset", "no-clock", "split", null] as const)
    expect([on, when, R.question({ off: !on, when, fable: "north.example", other: "south.example" })])
      .toEqual([on, when, old.RT.powerWords(!on, when === "split" ? "fable-on-a" : when && "reset-first", when, "north.example", "south.example")]);
});

test("bars stand on Israel's hours, days and quarters, the last one holding now; what was not read is not empty", async () => {
  const a = await answer("usual");
  for (const [span, n, last] of [["48h", 48, "17:00"], ["7d", 28, "12:00"], ["30d", 30, "00:00"]] as const) {
    const t = plain(R.grid(span, NOW));
    expect([span, t.length - 1, R.clock(t[n - 1], NOW)]).toEqual([span, n, last]);
    expect(t[n]).toBeGreaterThan(NOW);
    const v = R.bars(a, span, NOW, false);
    expect(new Set(plain(v.gap))).toEqual(new Set([""]));
    expect(new Set(plain(R.bars({ ...a, bars: {} }, span, NOW, false).gap))).toEqual(new Set(["wait"]));
    expect(new Set(plain(R.bars({ ...a, bars: {}, failed: [span] }, span, NOW, false).gap))).toEqual(new Set(["lost"]));
  }
  expect(plain(R.bars(await answer("young"), "48h", NOW, false).gap).filter((g: string) => g === "none").length).toBeGreaterThan(10);
  // Every week of the past year: the nights the clock changes have a bar of 23 or 25 hours, and no day is lost.
  const long = new Set<number>();
  for (let ago = 0; ago < 53; ago++) {
    const days: number[] = plain(R.grid("30d", NOW - ago * 7 * 24 * H));
    expect(days.length).toBe(31);
    days.slice(1).forEach((t, i) => long.add((t - days[i]!) / H));
  }
  expect([...long].sort()).toEqual([23, 24, 25]);
});

test("a value the answer cannot have makes the whole answer unusable: a broken one never replaces a good one", async () => {
  const good = plain(await answer("usual"));
  expect(plain(R.usable(good))).toEqual(good);
  const broken: [string, (a: any) => void][] = [
    ["a number over 100", (a) => { a.accounts[0].left = 101; }], ["no number at all", (a) => { delete a.accounts[0].left; }], ["words for a time", (a) => { a.accounts[1].reset = "soon"; }],
    ["a line that goes back in time", (a) => { a.accounts[0].line.reverse(); }], ["a rule nobody knows", (a) => { a.order.rule = "new"; }], ["a bar too few", (a) => { a.bars["48h"].starts.pop(); }],
    ["a negative count", (a) => { a.threads["3h"].rows[0].tokens = -1; }], ["an address where a name goes", (a) => { a.accounts[0].name = "someone@example.com"; }], ["no log", (a) => { delete a.log; }],
  ];
  for (const [what, spoil] of broken) { const a = structuredClone(good); spoil(a); expect([what, R.usable(a)]).toEqual([what, null]); }
  for (const junk of [null, [], 3, "x", {}]) expect(R.usable(junk)).toBeNull();
});

test("a part the server could not read stays as it was; the others are the new ones", async () => {
  const was = await answer("usual"), next = plain(await answer("first"));
  const { accounts } = next;
  Object.assign(next, { plan_at: null, failed: ["plan"], bars: {}, threads: {}, accounts: accounts.map((c: any) => ({ ...c, left: null, reset: null, read_at: null, fable: null, past: [], line: [], plan: [] })) });
  const a = R.filled(R.usable(next), was);
  expect(plain(a.accounts.map((c: any) => [c.left, c.serves]))).toEqual([[24, "none"], [96, "all"]]); // the old numbers, today's order
  expect([a.plan_at, Object.keys(a.bars), Object.keys(a.threads)]).toEqual([was.plan_at, ["48h", "7d", "30d"], ["3h", "24h"]]);
  expect(R.filled(was, null)).toBe(was);
});
