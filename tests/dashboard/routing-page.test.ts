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

test("a gap in merged service spans leaves a late order first in line", async () => {
  const { stretches } = await import("../../src/routing/answer");
  const at = SATURDAY - 5 * H, now = at + 9 * MIN;
  Date.now = () => now;
  const d = routingDashboard({ scene: "idle" });
  open.push(d);
  const a = R.usable(await d.settled());
  const c = a.accounts[0], last = at + 6 * MIN;
  const slots = [at - 24 * MIN, last].map(t => ({ key: c.key, slot: Math.floor(t / (5 * MIN)) }));
  c.served = stretches(slots).get(c.key)!.map(([x, y]) => [x, Math.min(y, now)]);
  c.last = last;
  c.order_last = at - 24 * MIN;
  a.order.at = at;
  a.served_at = now;
  expect(R.status(a, c, now).strong).toBe("First in line at 12:00");
  c.order_last = "noon";
  expect(R.usable(a)).toBeNull();
  delete c.order_last;
  const old = R.usable(a);
  expect(R.status(old, old.accounts[0], now).strong).toBe("First in line at 12:00");
});

test("each card says in a few words what its account does, in every state", async () => {
  const want: Partial<Record<SceneName, string[][]>> = {
    usual: [["24% left", "Serving now, its week ends first", "Fable 41% left"], ["96% left", "Next, about Sun 16:00", "Fable 98% left"]],
    first: [["0% left", "Empty now, back Mon 00:55", "Fable 18% left"], ["88% left", "Serving now, the other is empty", "Fable 98% left"]],
    empty: [["0% left", "Empty now, back Sun 04:37", "Fable 41% left"], ["0% left", "Empty now, back Tue 04:37", "Fable 12% left"]],
    // With one account or three the controller does not confirm the order: no reason, and no time for what comes next.
    one: [["24% left", "Serving now", "Fable 41% left"]],
    three: [["24% left", "Serving now", "Fable 41% left"], ["96% left", "Waiting", "Fable 98% left"], ["71% left", "Waiting", "Fable 80% left"]],
    // Where new work goes and whose requests went through are two things.
    still: [["24% left", "Still used, by threads from before", "Fable 41% left"], ["96% left", "First in line, nothing served yet", "Fable 98% left"]],
    both: [["24% left", "Still used, by threads from before", "Fable 41% left"], ["96% left", "Serving now, its week ends first", "Fable 98% left"]],
    idle: [["24% left", "First in line, nothing served in 15 min", "Fable 41% left"], ["96% left", "Next, about Sun 16:00", "Fable 98% left"]],
    loose: [["24% left", "First in line", "Fable 41% left"], ["96% left", "Next, about Sun 16:00", "Fable 98% left"]],
    off: [["24% left", "Serving now, the hub's own order", "Fable 41% left"], ["96% left", "Next, about Sun 16:00", "Fable 98% left"]],
    split: [["24% left", "Serving Fable now", "Fable 41% left"], ["96% left", "Serving Opus, Sonnet now", "Fable 98% left"]],
    unread: [["24% left", "Serving now, its week ends first", "Fable 41% left"], ["No reading", "Waiting", ""]],
    paused: [["24% left", "Paused until 20:37", "Fable 41% left"], ["96% left", "Serving now, the other is paused", "Fable 98% left"]],
    five: [["24% left", "Paused until 20:07, 5-hour limit", "Fable 41% left"], ["96% left", "Serving now, the other is paused", "Fable 98% left"]],
    fable: [["24% left", "Serving Opus, Sonnet now", "Fable empty, back Mon 00:55"], ["96% left", "Serving Fable now", "Fable 98% left"]],
    signedOut: [["24% left", "Serving now, the only account", "Fable 41% left"], ["No reading", "Signed out, on the hub", ""]],
    disabled: [["24% left", "Serving now, the only account", "Fable 41% left"], ["No reading", "Disabled, on the hub", ""]],
    /** The plan and the hub disagree: no time is said. */
    changing: [["24% left", "Still used, by threads from before", "Fable 41% left"], ["96% left", "First in line, nothing served yet", "Fable 98% left"]],
  };
  for (const [scene, rows] of Object.entries(want)) expect([scene, cards(await answer(scene as SceneName))]).toEqual([scene, rows]);
});

test("requests that are missing, failed or old make no claim, and an account that is out keeps its word", async () => {
  const a = await answer("usual"), says = (x: any, now = NOW) => { const s = R.status(x, x.accounts[0], now); return [s.strong, s.rest, s.on]; };
  expect(says(a)).toEqual(["Serving now", "its week ends first", true]);
  for (const x of [{ ...a, served_at: null }, { ...a, failed: ["served"] }, { ...a, served_at: NOW - 6 * MIN }]) expect(says(x)).toEqual(["First in line", "", false]);
  // The quarter of an hour counts back from when the requests were read, for all accounts from the same moment.
  const last = (north: number, south: number) => ({ ...a, accounts: a.accounts.map((c: any, i: number) => ({ ...c, last: NOW - (i ? south : north) * MIN })) });
  expect(says(last(14, 90))).toEqual(["Serving now", "its week ends first", true]);
  expect(says(last(16, 1))).toEqual(["First in line", "nothing served yet", false]);
  expect(says(last(16, 16))).toEqual(["First in line", "nothing served in 15 min", false]);
  const paused = await answer("paused");
  expect(R.status({ ...paused, accounts: paused.accounts }, paused.accounts[0], NOW).strong).toBe("Paused until 20:37");
  expect(paused.accounts[0].last).toBeGreaterThan(NOW - MIN); // although its requests of just now are on record
});

test("a change made here holds until the hub was read after it, and is not offered twice", async () => {
  const a = await answer("usual"), at = NOW + 5_000, of = (applied: string | null, to: string) => { const x = R.after(a, { at, to, applied }), w = R.orderWords(x.order, NOW + MIN); return [w.state, w.since, w.press, R.status(x, x.accounts[0], NOW + MIN).rest, R.noPlan(x)]; };
  const wait = ["not known who serves", "No plan until the hub is read again"];
  expect(of("OFF", "off")).toEqual(["Off", "since 17:37, every model may use either account", "Turn on", ...wait]);
  expect(of("ON", "partition")).toEqual(["On", "since 17:37", "Turn off", ...wait]);
  for (const applied of [null, "UNKNOWN"]) for (const to of ["off", "partition"]) expect(of(applied, to)).toEqual(["Not confirmed", "", "", ...wait]);
  expect(of("APPLYING", "off").slice(0, 3)).toEqual(["Changing", "", ""]);
  // A read that began after the change is the order now.
  expect(R.after({ ...a, order: { ...a.order, at } }, { at, to: "off", applied: "OFF" }).order.state).toBe("on");
});

test("one form for a date: the weekday and time, with the day from six days on, and the month where the day could be another's", () => {
  const day = 24 * H;
  // These exact labels span New Year from a Saturday on 26 December, 17:37 in Israel.
  let year = new Date(NOW).getUTCFullYear();
  while (new Date(Date.UTC(year, 11, 26)).getUTCDay() !== 6) year--;
  const at = Date.UTC(year, 11, 26, 15, 37);
  expect([0, 1, 5, 8, -8, 30].map((n) => R.clock(at + n * day, at))).toEqual(["17:37", "Sun 17:37", "Thu 17:37", "Sun 3, 17:37", "Fri 18, 17:37", "Mon 25 Jan, 17:37"]);
  expect(R.clock(Date.UTC(year, 8, 15, 9), at)).toMatch(/^\w{3} 15 Sep, 12:00$/); // not "Sept"
  expect(R.orderWords({ state: "on", off: false, since: at - 8 * day, rule: "reset", when: "reset" }, at).since).toBe("since Fri 18, 17:37");
});

test("what could not be read again is said with its time, and never as now", async () => {
  const a = await answer("usual");
  expect(cards(a, NOW + 20 * MIN)).toEqual([["24% left at 17:37", "Served at 17:37", "Fable 41% left"], ["96% left at 17:37", "waited at 17:37", "Fable 98% left"]]);
  // A pause that is over is no reason any more.
  const p = await answer("paused");
  p.order.at = NOW + 4 * H;
  expect(R.status(p, p.accounts[0], NOW + 4 * H).strong).not.toContain("Paused");
});

test("an old order is joined with the requests of its own quarter of an hour, never with later ones", async () => {
  const a = await answer("usual"), at = NOW - 9 * MIN, later = NOW + MIN; // only the looks at the hub have failed since `at`
  const says = ({ served, order_last }: { served: number[][]; order_last: number | null }, serves = "all", more = {}) => {
    const x = { ...a, ...more, order: { ...a.order, at }, accounts: a.accounts.map((c: any, i: number) => i ? c : { ...c, serves, served, order_last, last: NOW }) };
    const s = R.status(x, x.accounts[0], later);
    return [s.strong, s.rest].filter(Boolean).join(", ");
  };
  const from = (x: number, y: number, last: number | null = null) => ({
    served: [[at + x * MIN, at + y * MIN]], order_last: last === null ? null : at + last * MIN,
  });
  expect([says(from(4, 9)), says(from(4, 9), "none")]).toEqual(["First in line at 17:28", "waited at 17:28"]); // the one request came after it
  expect(says(from(-2, 9))).toBe("First in line at 17:28"); // the slot of that moment: before or after it is not known
  expect([says(from(-60, 9, -5)), says(from(-60, 9, -5), "none"), says(from(-60, -14, -14))]).toEqual(["Served at 17:28", "Still used at 17:28", "Served at 17:28"]);
  expect([says(from(-60, -16, -16)), says({ served: [], order_last: null })]).toEqual(["First in line at 17:28", "First in line at 17:28"]);
  for (const served_at of [null, at - 6 * MIN]) expect(says(from(-60, -7, -7), "all", { served_at })).toBe("First in line at 17:28");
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
  // A request of an account that is gone, or of none, was a request all the same: somebody served it, and nobody knows who.
  const loose = await answer("loose"), [first] = loose.accounts;
  expect([-51, -49, -0.2].map((h) => [R.servedAt(loose, first, at(h)), plain(R.said(loose, first, at(h), NOW)).at(-1)]))
    .toEqual([["unknown", "not known who served"], ["nobody", "no request went through"], ["unknown", "not known who served"]]);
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
  const alone = await answer("usual"); // nobody takes over from the only one
  alone.accounts.pop();
  expect(plain(R.moments(alone, alone.accounts[0], NOW).map((m: any) => m.words))).toEqual(["Empty", "Back"]);
  for (const scene of ["split", "pending", "unread"] as const) expect(await words(scene)).toEqual([[], []]);
  expect(await words("three")).toEqual([[], [], []]);
  const a = await answer("empty"), [first] = plain(R.nobody(a, NOW + 240 * H));
  expect(first.map((t: number) => R.clock(t, NOW))).toEqual(["17:37", "Sun 04:37"]);
  expect(plain(R.nobody(await answer("usual"), NOW + 48 * H))).toEqual([]);
});

test("while nobody can serve now, the time of the first return is said however near it is, and goes when it comes", async () => {
  const until = async (scene: SceneName) => { const t = R.shutUntil(await answer(scene), NOW); return t === null ? null : R.clock(t, NOW); };
  expect([await until("soon"), await until("ending"), await until("empty")]).toEqual(["18:14", "17:57", "Sun 04:37"]);
  for (const scene of ["usual", "first", "later", "paused", "split", "unread", "pending"] as const) expect([scene, await until(scene)]).toEqual([scene, null]);
  const a = await answer("ending"), back = R.shutUntil(a, NOW), read = back - 2 * MIN, late = { ...a, plan_at: read, order: { ...a.order, at: read } }; // read again two minutes before the end
  expect([R.shutUntil(late, back - 1000), R.shutUntil(late, back), R.shutUntil(late, back + MIN)]).toEqual([back, null, null]);
  // The chart keeps its hour's limit: this short rest is not among its gaps.
  const gaps = plain(R.nobody(a, NOW + 48 * H)) as [number, number][];
  expect(gaps.length).toBeGreaterThan(0);
  expect(gaps.every(([from, until]) => from > NOW && until - from > H)).toBe(true);
});

test("one account empty for the week, the other held by its five-hour limit: the line, the card and the chart say one time", async () => {
  const a = await answer("emptyFive"), [north, south] = a.accounts, back = R.shutUntil(a, NOW);
  expect(R.clock(back, NOW)).toBe("20:07");
  expect(plain(R.status(a, south, NOW))).toEqual({ strong: "Paused until 20:07", rest: "5-hour limit", on: false });
  expect(south.plan[0][0]).toBe(back);
  // The pool is not empty, yet nobody serves: the grey stretch on the chart ends at that time too.
  expect(a.empty_at).toBeNull();
  expect(plain(R.nobody(a, NOW + 240 * H))).toEqual([[NOW, back]]);
  // The next one is the reset of an account that is empty, unless the plan knows an earlier one.
  expect(north.plan[0][0]).toBeGreaterThan(back);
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
  for (const [scene, why] of [["usual", null], ["split", "No plan while both serve"], ["pending", "No plan: the order is not confirmed"], ["three", "No plan: the order is not confirmed"], ["one", "No plan: the order is not confirmed"], ["unread", "No plan: one account has no reading"]] as const)
    expect([scene, R.noPlan(await answer(scene))]).toEqual([scene, why]);
});

test("the order wears the name of the rule that runs, and the question before the switch keeps its words", async () => {
  const of = async (scene: SceneName) => { const { order } = await answer(scene), w = R.orderWords(order, NOW); return [w.name, w.state, w.since, w.press, R.question(order)]; };
  const off = "Every model will use both accounts at normal priority. ", on = "Everything will go to the account whose week resets first. When it runs out, the other takes over.";
  expect(await of("usual")).toEqual(["Soonest reset goes first", "On", "since Thu 18:01", "Turn off", off + "The account whose week resets first will no longer go first."]);
  expect(await of("off")).toEqual(["Soonest reset goes first", "Off", "since 14:37, every model may use either account", "Turn on", on]);
  expect(await of("split")).toEqual(["Fable split", "On", "since Thu 18:01, Fable goes to north.example", "Turn off", off + "Fable can use the other account’s weekly allowance too."]);
  expect((await of("pending")).slice(0, 4)).toEqual(["Soonest reset goes first", "Not confirmed", "", "Turn off"]);
  const ask = (off: boolean, when: string | null) => R.question({ off, when, fable: "north.example", other: "south.example" });
  expect(ask(true, "no-clock")).toBe(on + " No reset time is known now. Until one is, Fable goes to north.example first and everything else to south.example first.");
  expect(ask(false, "no-clock")).toBe(ask(false, "reset"));
  expect(ask(true, "split")).toBe("Fable will prefer the Fable account, and other models will prefer the other account. If one runs out, the other takes over.");
  expect(ask(true, null)).toBe("The hub did not say which rule this turns on.");
  expect(ask(false, null)).toBe(off + "The hub did not say which rule this turns off.");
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

test("the plan of before comes back only under an order the server draws one for; what was read stays", async () => {
  const was = await answer("usual"), next = plain(was);
  Object.assign(next, { plan_at: null, empty_at: null, failed: ["plan"], accounts: next.accounts.map((c: any) => ({ ...c, left: null, past: [], line: [], plan: [] })) });
  const before = { ...was, empty_at: NOW + H };
  for (const [rule, has] of [["reset", true], ["off", true], ["split", false], ["no-clock", false], [null, false]] as const) {
    const a = R.filled(R.usable({ ...next, order: { ...next.order, rule } }), before);
    expect([rule, a.empty_at, ...plain(a.accounts.map((c: any) => [c.line.length > 0, c.plan.length > 0, c.left, c.past.length > 0]))]).toEqual([rule, has ? NOW + H : null, [has, has, 24, true], [has, has, 96, true]]);
  }
});
