// GET /api/routing-page over an invented hub, log and store: who serves, why, what comes next, and that no part of the
// answer can hold up, overtake or empty another.
import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { labelHash } from "../../src/lib/hash";
import { namesOf, routingAnswer, stretches, tenth, type HubAccount, type HubRead } from "../../src/routing/answer";
import { changes, offStretches, since, withoutAddress } from "../../src/routing/log";
import { EMAILS, FABLE, OPUS, routingDashboard, SONNET, type Options, type SceneName } from "./fixtures/routing";

const MIN = 60_000, H = 60 * MIN;
const open: ReturnType<typeof routingDashboard>[] = [];
const dashboard = (o: Options = {}) => { const d = routingDashboard(o); open.push(d); return d; };
const clock = Date.now;
afterEach(() => { Date.now = clock; for (const d of open.splice(0)) d.close(); });
const hours = (t: number | null | undefined) => t == null ? null : Math.round((t - Date.now()) / H * 10) / 10 + 0;
const half = (n: number) => Math.round(n * 2) / 2 + 0, mine = (sql: string) => /^SELECT credential, intDiv|AS first, count|AS errors429|groupUniqArray\(credential\)|session_folder_days/.test(sql);
const who = (a: any) => a.accounts.map((c: any) => [c.name, c.serves, c.out && [c.out.why, hours(c.out.until)], c.gone]);

test("who serves is read off the hub, with the reason when an account does not", async () => {
  const want: Partial<Record<SceneName, unknown>> = {
    usual: [["north.example", "all", null, null], ["south.example", "none", null, null]],
    first: [["north.example", "none", ["empty", 31.3], null], ["south.example", "all", null, null]],
    empty: [["north.example", "none", ["empty", 11], null], ["south.example", "none", ["empty", 59], null]],
    one: [["north.example", "all", null, null]],
    three: [["north.example", "all", null, null], ["south.example", "none", null, null], ["west.example", "none", null, null]],
    split: [["north.example", ["Fable"], null, null], ["south.example", ["Opus", "Sonnet"], null, null]],
    fable: [["north.example", ["Opus", "Sonnet"], null, null], ["south.example", ["Fable"], null, null]],
    paused: [["north.example", "none", ["paused", 3], null], ["south.example", "all", null, null]],
    five: [["north.example", "none", ["five", 2.5], null], ["south.example", "all", null, null]],
    signedOut: [["north.example", "all", null, null], ["south.example", "none", null, "signed-out"]],
    disabled: [["north.example", "all", null, null], ["south.example", "none", null, "disabled"]],
    /** The hub does not do what the plan wants: the page says what the hub does. */
    changing: [["north.example", "none", null, null], ["south.example", "all", null, null]],
  };
  for (const [scene, rows] of Object.entries(want)) expect([scene, who(await dashboard({ scene: scene as SceneName }).settled())]).toEqual([scene, rows]);
});

test("the order: on, off, not confirmed; the rule that runs; since when, and by whom", async () => {
  const of = async (scene: SceneName) => { const { order: o, off } = await dashboard({ scene }).settled(); return [o.state, o.off, o.rule, hours(o.since), o.actor, o.notice, off.map((s: number[]) => s.map(hours))]; };
  const before = [-53, -47.6], you = "you, from this page";
  expect(await of("usual")).toEqual(["on", false, "reset", -47.6, you, null, [before]]);
  expect(await of("split")).toEqual(["on", false, "split", -47.6, you, null, [before]]);
  expect(await of("off")).toEqual(["off", true, "off", -3, you, null, [before, [-3, 0]]]);
  expect(await of("pending")).toEqual(["unknown", false, null, -47.6, you, "The hub says: readback unavailable or inventory changed", [before]]);
  expect((await of("affinity"))[5]).toBe("Sessions that are already open may stay on their old account for now.");
});

test("while the hub is being changed nobody is said to serve or not to", async () => {
  const account = (key: string, rank: number): HubAccount => ({ key, name: key, handle: null, ids: [], gone: null, models: [FABLE, OPUS], rank, out: false, fable: false, week: null, pauses: [], five: null, saved: { left: null, kind: null, until: null, used: null, checked: null } });
  const read = async (o: Partial<HubRead>) => {
    const a = await routingAnswer({ queryJSON: async () => [] }, { limits: { plan: () => undefined, fresh: async () => undefined } as any, tokensSQL: () => "", nameThreads: () => [],
      hub: async () => ({ applied: "ON", reason: "", mode: "partition", rule: "reset", when: "reset", changing: false, fable: null, accounts: [account("a", 0), account("b", 1)], events: [], lost: 0, ...o }) })();
    return [a.order!.state, a.accounts!.map(c => [c.serves, c.left])];
  };
  expect(await read({})).toEqual(["on", [["all", null], ["none", null]]]);
  for (const o of [{ changing: true }, { applied: "APPLYING" }]) expect(await read(o)).toEqual(["changing", [[null, null], [null, null]]]);
});

test("a last sliver is not empty, and an unknown is not 0", () => {
  expect([0, 0.004, 0.04, 0.26, 99.96, null, undefined].map(tenth)).toEqual([0, 0.1, 0.1, 0.3, 100, null, null]);
});

test("there is a plan only where one account serves at a time, and a missing reading empties nothing else", async () => {
  for (const [scene, has] of [["usual", true], ["off", true], ["split", false], ["pending", false], ["unread", false], ["three", false], ["one", false]] as const) {
    const a = await dashboard({ scene }).settled();
    expect([scene, a.accounts.map((c: any) => [c.line.length > 0, c.plan.length > 0])]).toEqual([scene, a.accounts.map(() => [has, has])]);
    expect(a.accounts[0].left).toBe(24);
  }
  const { accounts } = await dashboard({ scene: "unread" }).settled();
  expect([accounts[1].left, accounts[1].fable, accounts[1].past]).toEqual([null, null, []]);
});

test("the plan is the one of Usage limits: the two lines add up to its total, and it runs out at the same time", async () => {
  for (const scene of ["usual", "first", "off"] as const) {
    const now = Date.now(), real = Date.now;
    Date.now = () => now;
    try {
      const d = dashboard({ scene }), a = await d.settled(), limits: any = await (await d.ask("/api/limits")).json(), total = limits.cards[0].limits[0];
      expect([scene, a.empty_at]).toEqual([scene, total.empty_at]);
      expect(total.future.length).toBeGreaterThan(5);
      total.future.forEach(([t, sum]: number[], i: number) => {
        expect(a.accounts.map((c: any) => c.line[i][0])).toEqual([Math.round(t!), Math.round(t!)]);
        expect(Math.abs(a.accounts[0].line[i][1] + a.accounts[1].line[i][1] - sum!)).toBeLessThan(0.011); // two numbers, each to a hundredth
      });
    } finally { Date.now = real; }
  }
});

test("the past says who served from the requests, never from a falling number", async () => {
  const a = await dashboard().settled(), spans = a.accounts.map((c: any) => c.served.map((s: number[]) => s.map(hours)));
  expect(spans[0].map((s: number[]) => s.map(half))).toEqual([[-78, -53], [-47.5, -30], [-27, 0]]);
  expect(spans[1].map((s: number[]) => s.map(half))).toEqual([[-96, -78], [-30, -27]]);
  // No request on record: the numbers fell all the same, and nobody is said to have served.
  const quiet = await dashboard({ scene: "quiet" }).settled();
  expect([quiet.accounts.map((c: any) => c.served), quiet.since, quiet.accounts[0].past[0].pts.length > 50]).toEqual([[[], []], null, true]);
  expect(hours((await dashboard({ scene: "young" }).settled()).since)).toBe(-30);
});

test("slots become stretches; a pause ends one only when it is long or another account served in it", () => {
  const five = 5 * MIN, at = (n: number) => n * five;
  const s = stretches([[0, "a"], [1, "a"], [5, "a"], [20, "a"], [21, "b"], [23, "a"], [23, "b"]].map(([slot, key]) => ({ slot, key }) as { slot: number; key: string }));
  expect(s.get("a")).toEqual([[at(0), at(6)], [at(20), at(21)], [at(23), at(24)]]);
  expect(s.get("b")).toEqual([[at(21), at(24)]]);
});

test("models are said by family, by version only when a family is split", () => {
  const all = [FABLE, OPUS, "claude-opus-5-6", SONNET, "mystery-1"];
  expect(namesOf([SONNET, FABLE], all)).toEqual(["Fable", "Sonnet"]);
  expect(namesOf([OPUS, "mystery-1"], all)).toEqual(["Opus 5.5", "mystery-1"]);
});

test("no address, credential id or key of a session leaves in the words; the log speaks in short names", async () => {
  const d = dashboard(), text = JSON.stringify(await d.settled());
  expect(text).not.toContain("@");
  for (const email of Object.values(EMAILS)) expect(text).not.toContain(email);
  const address = "someone@example.com";
  expect(withoutAddress(`${address}.json went first (${address})`)).toBe("example.com went first (example.com)");
  expect(existsSync(d.log())).toBeFalse();
  expect(d.state.patched).toEqual([]);
});

test("tokens by account and family, hits by account, and nothing for an account the hub no longer has", async () => {
  const a = await dashboard().settled();
  expect(Object.entries(a.bars).map(([k, b]: any) => [k, b.hours, b.starts.length])).toEqual([["48h", 1, 48], ["7d", 6, 28], ["30d", 24, 30]]);
  const north = a.bars["48h"].by[labelHash("a")];
  expect(Object.keys(north.fam).sort()).toEqual(["fable", "haiku", "opus", "other", "sonnet"]);
  expect(north.fam.fable).toHaveLength(48);
  expect(north.limits.reduce((x: number, y: number) => x + y, 0)).toBe(7);
  expect((await dashboard({ scene: "one" }).settled()).bars["48h"].by).not.toHaveProperty(labelHash("b"));
});

test("threads have a title, a place and an id to copy; projects have plain names", async () => {
  const a = await dashboard().settled(), [lead, long, , ferry] = a.threads["3h"].rows, last = a.threads["3h"].rows.at(-1);
  expect([lead.title, lead.where, lead.copy, lead.on]).toEqual(["Harbour lead: tide tables", "harbour, on the M1", { value: "thread:fixture-1111", kind: "thread" }, ["north.example", "south.example"]]);
  expect(lead.fam).toEqual({ fable: 13e6, opus: 4e6, sonnet: 2e6, haiku: 1e6, other: 1e6 });
  expect([long.on, ferry.copy.kind, last.title, last.copy]).toEqual([["north.example"], "session", "Requests with no session id", null]);
  expect(a.threads["24h"].rows[0].tokens).toBe(lead.tokens * 5);
  expect(a.projects.week.rows.map((r: any) => r.title)).toEqual(["harbour", "lighthouse", "ferry", "quay", "Other folders", "No folder recorded", "buoys"]);
  expect(Object.keys(a.projects)).toEqual(["week", "lastweek"]);
});

test("the projects of 30 days are read only while somebody looks at them, then every ten minutes, Refresh or not", async () => {
  let now = Date.now(), broken = false;
  Date.now = () => now;
  const d = dashboard({ before: (sql) => { if (broken && sql.includes("INTERVAL 30 DAY") && sql.includes("session_folder_days")) throw Error("Timeout exceeded"); } });
  const reads = () => d.state.asked.filter((sql) => sql.includes("session_folder_days") && sql.includes("INTERVAL 30 DAY")).length;
  await d.settled();
  await d.settled(true);
  expect(reads()).toBe(0);
  const long = async (refresh = false) => [(await d.settled(refresh, "?projects=30d")).projects["30d"]?.rows[0].tokens, reads()];
  expect(await long()).toEqual([840e6, 1]);
  expect(await long(true)).toEqual([840e6, 1]);
  expect(Object.keys((await d.settled()).projects)).toEqual(["week", "lastweek"]);
  now += 11 * MIN;
  await d.settled();
  expect(reads()).toBe(1);
  // It fails: named for as long as it does, however often it is asked, and what was read stays with its time.
  broken = true;
  for (const wait of [0, 6_000, MIN, 5 * MIN]) {
    now += wait;
    const a = await d.settled(false, "?projects=30d");
    expect([a.failed, a.projects["30d"].rows[0].tokens, now - a.projects["30d"].at >= 11 * MIN]).toEqual([["projects 30d"], 840e6, true]);
  }
  broken = false;
  now += 6_000;
  expect((await d.settled(false, "?projects=30d")).failed).toEqual([]);
  for (const bad of ["?projects=week", "?projects=30d&x=1", "?x"]) expect((await d.ask("/api/routing-page" + bad)).status).toBe(400);
});

test("this week and last week are read again as soon as Monday has begun, and 30 days with each day", async () => {
  // The next Monday 00:00 in Israel, from the clock's own days.
  const day = (t: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", weekday: "short" }).format(t), start = Date.now();
  let monday = Math.ceil(start / H) * H;
  while (day(monday) !== "Mon" || day(monday - 1) !== "Sun") monday += H;
  let now = monday - 5_000;
  Date.now = () => now;
  const d = dashboard();
  const at = async () => { const a = await d.settled(false, "?projects=30d"); return ["week", "lastweek", "30d"].map((k) => a.projects[k].at - monday); };
  expect(await at()).toEqual([-5_000, -5_000, -5_000]);
  now = monday + 1_000;
  expect(await at()).toEqual([1_000, 1_000, 1_000]);
  now = monday + 30_000;
  expect(await at()).toEqual([1_000, 1_000, 1_000]);
});

test("no hour, day or week is taken from the store's clock: every question holds the time of the one who asks", async () => {
  const now = Date.now(), d = dashboard();
  Date.now = () => now;
  await d.settled(false, "?projects=30d");
  const own = d.state.asked.filter((sql) => mine(sql) && !sql.includes("AS first, count()"));
  expect(own.length).toBe(9);
  // One use of the store's own clock is right: which of its rows may have expired.
  for (const sql of own) { expect(sql.replace(/max\(last_ts\) >= now64\(3\)/, "")).not.toMatch(/now(64)?\(/); expect(sql).toContain("fromUnixTimestamp64Milli("); }
  const last = own.find((sql) => sql.includes("- 7, 3, 'Asia/Jerusalem')"))!;
  expect(last).toContain(`toStartOfWeek(fromUnixTimestamp64Milli(${now}), 1, 'Asia/Jerusalem')`);
});

test("requests that name no account of the hub are kept as their own list, and stay out of the accounts'", async () => {
  const a = await dashboard({ scene: "loose" }).settled(), at = (all: number[][]) => all.map((s) => s.map(hours).map((h) => half(h!)));
  expect([at(a.loose), hours(a.loose_last), a.accounts.map((c: any) => hours(c.last))]).toEqual([[[-52, -50], [-0.5, 0]], 0, [-1, -27]]);
  expect(at(a.accounts[0].served).at(-1)).toEqual([-27, -1]);
  const usual = await dashboard().settled();
  expect([usual.loose, usual.loose_last]).toEqual([[], null]);
});

test("same-slot future successes leave service history unchanged", async () => {
  const now = Math.floor(Date.now() / (5 * MIN)) * 5 * MIN + MIN;
  Date.now = () => now;
  const account = (key: string): HubAccount => ({ key, name: key, handle: null, ids: [], gone: null, models: [OPUS], rank: 0, out: false, fable: false, week: null, pauses: [], five: null, saved: { left: null, kind: null, until: null, used: null, checked: null } });
  const row = (credential: string, at: number) => ({ credential, slot: Math.floor(at / (5 * MIN)), last: at }), ahead = now + MIN;
  const read = routingAnswer({ queryJSON: async (sql: string) => (sql.startsWith("SELECT credential, intDiv") ? [row("a", now - 60 * MIN), row("a", ahead), row("gone", ahead)] : []) as any }, { limits: { plan: () => undefined, fresh: async () => undefined } as any, tokensSQL: () => "", nameThreads: () => [],
    hub: async () => ({ applied: "ON", reason: "", mode: "partition", rule: "reset", when: "reset", changing: false, fable: null, accounts: [account("a")], events: [], lost: 0 }) });
  const a = await read(), first = a.accounts![0]!;
  expect([first.served.length, first.last, a.loose, a.loose_last]).toEqual([1, now - 60 * MIN, [], null]);
});

test("a request dated after now costs neither the page nor a word: it is left out until its time comes", async () => {
  let now = Math.floor(Date.now() / (5 * MIN)) * 5 * MIN + MIN;
  Date.now = () => now;
  const account = (key: string): HubAccount => ({ key, name: key, handle: null, ids: [], gone: null, models: [OPUS], rank: 0, out: false, fable: false, week: null, pauses: [], five: null, saved: { left: null, kind: null, until: null, used: null, checked: null } });
  const row = (credential: string, at: number) => ({ credential, slot: Math.floor(at / (5 * MIN)), last: at }), ahead = now + 20 * MIN;
  const read = routingAnswer({ queryJSON: async (sql: string) => (sql.startsWith("SELECT credential, intDiv") ? [row("a", now - 60 * MIN), row("a", ahead), row("gone", ahead)] : []) as any }, { limits: { plan: () => undefined, fresh: async () => undefined } as any, tokensSQL: () => "", nameThreads: () => [],
    hub: async () => ({ applied: "ON", reason: "", mode: "partition", rule: "reset", when: "reset", changing: false, fable: null, accounts: [account("a")], events: [], lost: 0 }) });
  const a = await read(), first = a.accounts![0]!, spans = [...first.served, ...a.loose];
  expect([first.served.length, first.last, a.loose, a.loose_last]).toEqual([1, now - 60 * MIN, [], null]);
  expect(spans.every(([x, y]) => x <= y && y <= now)).toBe(true);
  now = ahead + MIN;
  const then = await read();
  expect([then.accounts![0]!.last, then.loose_last]).toEqual([ahead, ahead]);
});

test("after a change what was read of the hub before it is not said any more, although the next look at the hub fails", async () => {
  let deaf = false, now = Date.now();
  Date.now = () => now;
  const d = dashboard({ look: () => { if (deaf) throw Error("silent"); } });
  await d.settled();
  const token = /name="csrf-token" content="([^"]+)"/.exec(await (await d.ask("/routing")).text())![1]!;
  now += 1_000;
  const r = await d.ask("/api/fable-split", { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": token, Origin: "https://dash.test" }, body: JSON.stringify({ mode: "off" }) });
  expect([r.status, Number(r.headers.get("X-Tokenlayer-At")), ((await r.json()) as any).applied]).toEqual([200, now, "OFF"]);
  deaf = true;
  const a = await d.settled(true);
  expect([a.failed, a.order.state, a.order.off, a.order.rule, a.accounts.map((c: any) => [c.serves, c.line.length, c.left])]).toEqual([["plan", "order"], "changing", true, null, [[null, 0, 24], [null, 0, 96]]]);
  deaf = false;
  now += 6_000;
  expect((await d.settled(true)).order).toMatchObject({ state: "off", off: true, rule: "off" });
});

test("a change the hub refused claims neither order until the hub was read again", async () => {
  let deaf = false, now = Date.now();
  Date.now = () => now;
  const d = dashboard({ look: () => { if (deaf) throw Error("silent"); } });
  const was = await d.settled(), token = /name="csrf-token" content="([^"]+)"/.exec(await (await d.ask("/routing")).text())![1]!;
  expect([was.order.state, "held" in was.order]).toEqual(["on", false]);
  for (const mode of ["off", "partition"]) {
    now += 11_000;
    deaf = false;
    await d.settled(true);
    now += 1_000;
    d.state.stuck = true; // the hub takes the change and reads back the old order
    // The new order writes nothing where the hub has it already, so there the hub itself is away.
    deaf = mode === "partition";
    const r = await d.ask("/api/fable-split", { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": token, Origin: "https://dash.test" }, body: JSON.stringify({ mode }) });
    expect([mode, r.status, Number(r.headers.get("X-Tokenlayer-At"))]).toEqual([mode, 503, now]);
    deaf = true;
    const a = await d.settled(true);
    expect([mode, a.order.state, a.order.off, a.order.rule, a.order.since, a.order.held, a.order.at, a.accounts.map((c: any) => [c.serves, c.line.length])])
      .toEqual([mode, "unknown", false, null, null, true, now, [[null, 0], [null, 0]]]);
    expect(a.off).toEqual(was.off); // no stretch without an order is drawn up to now
  }
});

test("a part that fails is named, keeps what it had, and holds nothing back", async () => {
  let broken = "";
  const d = dashboard({ before: (sql) => { if (broken && sql.includes(broken)) throw Error("Timeout exceeded"); }, look: () => { if (broken === "hub") throw Error("silent"); } });
  const good = await d.settled();
  expect(good.failed).toEqual([]);
  broken = "AS errors429";
  const bars = await d.settled(true);
  expect(bars.failed).toEqual(["48h", "7d", "30d"]);
  expect([bars.bars["7d"], bars.accounts[0].left, bars.order.state]).toEqual([good.bars["7d"], 24, "on"]);
  broken = "hub";
  const hub = await d.settled(true);
  expect(hub.failed).toContain("order");
  expect([hub.accounts.length, hub.order.state, hub.order.at]).toEqual([2, "on", bars.order.at]);
  // Never seen anything of the hub: unknown, not empty.
  const none = await dashboard({ scene: "silent" }).settled();
  expect([none.accounts, none.order, none.failed.includes("order"), none.threads["3h"].rows.length]).toEqual([null, null, true, 7]);
});

test("the page accepts the first order after an empty answer while the store is down", async () => {
  const start = Date.now(), gate = Promise.withResolvers<void>();
  let now = start;
  Date.now = () => now;
  const d = dashboard({ before: () => { throw Error("store down"); }, look: () => {
    now = start + 900;
    return gate.promise;
  } });
  const raw: any = await (await d.ask("/api/routing-page")).json();
  now = start + 1200;
  gate.resolve();
  expect([raw.plan_at, raw.order, raw.accounts, raw.wait.includes("order")]).toEqual([null, null, null, true]);
  const got = await d.settled();
  expect([got.plan_at, got.served_at, got.order.state, got.accounts.length]).toEqual([null, null, "on", 2]);
  expect(got.at - raw.at).toBeGreaterThanOrEqual(0);

  // Exercise get's actual rejection rule, including the tie when both reads started together.
  const page = await Bun.file("src/dashboard/route.js").text();
  const rule = page.match(/if \(([^\n]+)\) return more;/)![1]!;
  expect(runInNewContext(rule, { raw, got })).toBeFalse();
  expect(runInNewContext(rule, { raw: got, got: { ...raw, at: got.at - 1 } })).toBeTrue();
});

test("the first order can replace a failed hub read even while the store stays down", async () => {
  let now = Date.now(), down = true;
  Date.now = () => now;
  const d = dashboard({ before: () => { throw Error("store down"); }, look: () => { if (down) throw Error("hub down"); } });
  const empty = await d.settled();
  expect(empty.failed).toContain("order");
  expect([empty.order, empty.plan_at]).toEqual([null, null]);
  down = false;
  now += 5001;
  const next = await d.settled();
  expect([next.order.state, next.plan_at, next.failed.includes("order")]).toEqual(["on", null, false]);
  expect(next.at).toBeGreaterThanOrEqual(empty.at);
});

test("a store that hangs does not keep the first answer: who serves and what is left come without it", async () => {
  const held = Promise.withResolvers<void>();
  const d = dashboard({ before: (sql) => mine(sql) ? held.promise : undefined }), start = performance.now();
  const r = await d.ask("/api/routing-page"), a: any = await r.json();
  expect(performance.now() - start).toBeLessThan(2000);
  expect([r.headers.get("X-Tokenlayer-Pending"), a.accounts.map((c: any) => c.left), a.accounts[0].serves, a.served_at]).toEqual(["1", [24, 96], "all", null]);
  expect(a.wait).toContain("served");
  held.resolve();
  expect((await d.settled()).wait).toEqual([]);
});

test("never more than two questions of the page at the store, and none asked twice for one answer", async () => {
  let now = 0, most = 0;
  const d = dashboard({ before: async (sql) => { if (!mine(sql)) return; most = Math.max(most, ++now); await Bun.sleep(3); now--; } });
  await Promise.all([d.ask("/api/routing-page"), d.ask("/api/routing-page"), d.ask("/api/routing-page")]);
  await d.settled();
  expect(most).toBe(2);
  const own = d.state.asked.filter(mine);
  expect(own.length).toBe(9);
  expect(new Set(own).size).toBe(own.length);
});

test("Refresh reads every open part again, also one that was being read when it was pressed", async () => {
  const gate = Promise.withResolvers<void>();
  let hold = false, looks = 0;
  const d = dashboard({ look: () => { looks++; return hold ? gate.promise : undefined; } });
  await d.settled();
  looks = 0;
  await d.settled(true);
  const once = looks, before = d.state.asked.length; // looks at the hub that one Refresh takes
  looks = 0;
  hold = true;
  await d.ask("/api/routing-page", { headers: { "X-Tokenlayer-Refresh": "1" } });
  // The hub is still being looked at: it changes now, after that look began, and Refresh is pressed again.
  d.to("first");
  await d.ask("/api/routing-page", { headers: { "X-Tokenlayer-Refresh": "1" } });
  hold = false;
  gate.resolve();
  const a = await d.settled();
  expect(a.accounts.map((c: any) => c.serves)).toEqual(["none", "all"]);
  expect([once > 0, looks]).toEqual([true, 2 * once]); // the one that was held saw the hub of before; this is of a second one
  const again = d.state.asked.slice(before);
  for (const part of ["AS slot", "AS errors429", "groupUniqArray(credential)", "session_folder_days"]) expect(again.some((sql) => sql.includes(part))).toBeTrue();
});

test("the log: steps, a change that failed, one on its way, and since when the order is as it is", () => {
  const now = Date.now(), at = (h: number) => new Date(now - h * H).toISOString(), name = (id: string) => ({ a: "north", b: "south" })[id];
  const pair = (op: string, stage: string, h: number, more: object = {}) => [{ op, stage, status: "intent", at: at(h), ...more }, { op, stage, status: "readback", at: at(h - 0.01), ...more }];
  const events = [...pair("1", "partition", 40), ...pair("2", "off", 30), ...pair("3", "partition", 20), { op: "4", id: "a", stage: "priority", status: "intent", fields: { priority: 100 }, at: at(2) },
    { op: "5", id: "b", stage: "priority", status: "intent", fields: { priority: 100 }, at: at(0.01) }, { op: "6", account: "gone@old.example", stage: "resets-set", left: 0, at: at(3) }];
  const list = changes(events, name, now);
  expect(list.map((c) => [c.sum, c.res, c.change])).toEqual([["south goes first", "wait", null], ["north goes first", "bad", null], ["old.example: saved resets set to 0", "ok", null],
    ["Turned this order on", "ok", "on"], ["Turned this order off", "ok", "off"], ["Turned this order on", "ok", "on"]]);
  expect(list[1]!.steps.at(-1)).toMatchObject({ bad: true, d: "No matching answer. The hub may still have the old order." });
  expect(hours(since(list, true)?.at)).toBe(-20);
  // The hub says off and the log's newest change says on: the log missed one, so nobody says since when.
  expect(since(list, false)).toBeNull();
  expect(offStretches(events, false, now).map((s) => s.map(hours))).toEqual([[-30, -20]]);
  // Off, and then on with nobody having seen when: not claimed.
  expect(offStretches(pair("7", "off", 5), false, now)).toEqual([]);
  expect(offStretches(pair("7", "off", 5), true, now).map((s) => s.map(hours))).toEqual([[-5, 0]]);
});
