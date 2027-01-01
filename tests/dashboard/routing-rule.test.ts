// The Routing page and the account cards say the rule that really runs. Every state here goes through the controller's
// real plan(), is written to a stand-in hub, and comes back through the real /api/state, /api/accounts, /api/overview and /api/routing-page.
// All times are relative to now.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createContext, runInContext } from "node:vm";
import { createHandler } from "../../src/dashboard/server";
import { overviewSource } from "../../src/dashboard/overview-source";
import { allowed, plan, type Observation, type State } from "../../src/fable/core";
import { fakeHub, models as three, observed, state } from "../fable/fixtures";

const globals = { Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, RegExp, isNaN, isFinite, Promise, Error, setTimeout, clearTimeout };
const routing: any = createContext({ ...globals }), usage: any = createContext({ ...globals });
runInContext(readFileSync("src/dashboard/route.js", "utf8"), routing);
runInContext(readFileSync("src/dashboard/model-families.js", "utf8"), usage);
runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), usage);
const { TLRoute: R } = routing, { TL } = usage;

const [FABLE, OPUS, SONNET] = three as [string, string, string], FABLE1 = "claude-fable-5-1", OPUS5 = "claude-opus-5";
const five = [FABLE, FABLE1, OPUS, OPUS5, SONNET];
const H = 3600_000, prefix = "Anthropic-Ratelimit-Unified-";
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

type Scene = { split?: "reset-first" | "fable-on-a"; mode?: "partition" | "off"; reload?: State["reload"];
  history?: (c: Observation) => Promise<any>; saved?: string; models?: string[]; store?: (s: any) => void; set?: (a: Tools, b: Tools) => void };
type Tools = { c: Observation; week(hours: number): void; five(hours: number): void; used(share: number, status?: string): void;
  fableOut(hours: number): void; readAgo(minutes: number): void; cool(model: string | null, hours: number): void };

/** One scene, read the way the page reads it. a is the Fable account. */
async function read(scene: Scene = {}) {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const hub: any = { ...fakeHub(), ...(scene.history ? { lastWeekly: scene.history } : {}) }, models = scene.models ?? three;
  hub.catalog = async (id: string) => allowed(models, { excluded_models: hub.rules[id] } as any);
  const tools = (c: Observation): Tools => {
    c.quota = structuredClone(c.quota);
    const signals = c.quota!.signals! as Record<string, string>, at = (h: number) => String((now + h * H) / 1000);
    c.model_quotas = { [FABLE]: structuredClone(c.quota!) };
    return { c, week: (h) => { signals[prefix + "7d-Reset"] = at(h); }, five: (h) => { signals[prefix + "5h-Reset"] = at(h); },
      used: (share, status = share >= 1 ? "rejected" : "allowed") => { signals[prefix + "7d-Utilization"] = String(share); signals[prefix + "7d-Status"] = status; },
      fableOut: (h) => [signals, c.model_quotas![FABLE]!.signals!].forEach((x) => Object.assign(x, { [prefix + "7d_oi-Utilization"]: "1", [prefix + "7d_oi-Status"]: "rejected", [prefix + "7d_oi-Reset"]: at(h) })),
      // Every reading of the account was taken this long ago, and nothing has gone through it since.
      readAgo: (m) => [c.quota!, ...Object.values(c.model_quotas!)].forEach((q) => { q!.observed_at = new Date(now - m * 60_000).toISOString(); }),
      cool: (model, h) => { c.cooldowns = [...(c.cooldowns ?? []), { scope: model ? "model" : "credential", model_key: model ?? "", retry_at: new Date(now + h * H).toISOString() }]; } };
  };
  scene.set?.(tools(hub.obs[0]), tools(hub.obs[1]));
  const s = { ...state(), mode: scene.mode ?? "partition", fableSplit: scene.split ?? "reset-first", ...(scene.reload ? { reload: scene.reload } : {}) } as State;
  for (const b of Object.values(s.baseline)) b.models = [...models];
  scene.store?.(s);
  const p = plan(s, hub.obs, now);
  for (const id of ["a", "b"]) await hub.patch(id, p.desired[id]);
  const dir = mkdtempSync(tmpdir() + "/routing-rule-");
  dirs.push(dir);
  // `saved`: the mode in the file the page reads. plan() refuses "auto", so the routing itself is always partition's or off's.
  writeFileSync(dir + "/state.json", JSON.stringify({ ...s, mode: scene.saved ?? s.mode }));
  const handle = createHandler({ hub, path: dir + "/state.json", events: dir + "/events.jsonl", logins: ["fixture"], origin: "https://dash.test",
    secret: "s", averageWeek: false, t3Threads: () => new Map(), ch: { queryJSON: async () => [] } as any });
  const get = async (path: string) => (await handle(new Request("https://dash.test" + path, { headers: { "Tailscale-User-Login": "fixture" } }))).json();
  const st = await get("/api/state"), asked: string[] = [], history = hub.lastWeekly;
  // Only what /api/accounts itself asks of the history: /api/state goes through the controller's own observe().
  if (history) hub.lastWeekly = (c: Observation) => (asked.push(c.id), history(c));
  const accounts = await get("/api/accounts"), overview = await get("/api/overview");
  // What the plan does, per model: the highest-priority account that is not told to refuse it.
  const ranked = (m: string) => ["a", "b"].filter(id => allowed(models, p.desired[id]!).includes(m))
    .sort((x, y) => (p.desired[y]!.priority ?? 0) - (p.desired[x]!.priority ?? 0));
  const goes = Object.fromEntries(models.map(m => [m, ranked(m)[0]]));
  // The hub skips unavailable models even when the controller left them in the catalog.
  const available = (m: string) => ranked(m).find(id => {
    const c = accounts[id === "a" ? 0 : 1];
    return !c.order.out && !(c.order.fable && m.startsWith("claude-fable-")) &&
      !c.cooldowns.some((p: any) => (!p.model_key || p.model_key === m) && Date.parse(p.retry_at) > now);
  });
  hub.lastWeekly = history;
  const page = R.usable(await get("/api/routing-page"));
  const { order } = page, serves = page.accounts.map((c: any) => c.serves);
  const expected = s.fableSplit === "fable-on-a" ? "split" : accounts.some((c: any) => c.order.week || c.order.five) ? "reset" : "no-clock";
  expect(order.when).toBe(expected);
  const cards = (overview.accounts as any[]).map((c) => TL.servesWords(c, overview.routing, overview.accounts));
  // Whether an account can take a model at all, by plan() itself: asked beside a healthy account that the rule puts second
  // for that model (under the reset order, one whose week resets much later). One model at a time: the fixed split
  // keeps a cooled Fable model where it is while another Fable model can go.
  const timed = s.fableSplit !== "fable-on-a" && accounts.some((c: any) => c.order?.week || c.order?.five);
  // `at`: the same question at a later time, with the limits that have ended by then gone and the others still as fresh as now.
  const can = (id: string, m: string, at = now) => {
    const x = structuredClone(hub.obs.find((c: any) => c.id === id)), y = observed("healthy"), fable = m.startsWith("claude-fable-");
    for (const q of at > now ? [x.quota, ...Object.values(x.model_quotas ?? {})] as any[] : []) {
      q.observed_at = new Date(Date.parse(q.observed_at) + at - now).toISOString();
      for (const w of ["7d", "7d_oi", "5h"]) if (Number(q.signals[`${prefix}${w}-Reset`]) * 1000 <= at)
        Object.assign(q.signals, { [`${prefix}${w}-Utilization`]: "0", [`${prefix}${w}-Status`]: "allowed", [`${prefix}${w}-Reset`]: String((at + 168 * H) / 1000) });
    }
    y.quota = { ...structuredClone(y.quota!), observed_at: new Date(at).toISOString() }; y.model_quotas = { [FABLE]: y.quota }; y.catalog = [...models];
    if (timed) y.quota!.signals![prefix + "7d-Reset"] = String((at + 400 * H) / 1000);
    const q = plan({ ...s, fableSplit: timed ? "reset-first" : "fable-on-a", fableAccount: fable || timed ? id : "healthy",
      baseline: { [id]: { ...s.baseline[id]!, models: [m] }, healthy: { ...s.baseline[id]!, models: [m], id: "healthy", name: "healthy", email: "healthy", auth_index: "healthy" } } }, [x, y], at);
    const other = q.desired.healthy!, own = q.desired[id]!, serves = (f: any) => allowed([m], f).length > 0;
    return serves(own) && (!serves(other) || own.priority! > other.priority!);
  };
  return { st, accounts, goes, available, cards, can, asked, now0: now, order, serves, page };
}
const all = (id: string) => ({ [FABLE]: id, [OPUS]: id, [SONNET]: id });

test("normal: everything is on the account whose week resets first, whichever account that is", async () => {
  for (const [first, other, ha, hb] of [["a", "b", 24, 48], ["b", "a", 48, 24]] as const) {
    const r = await read({ set: (a, b) => { a.week(ha); b.week(hb); } });
    expect(r.goes).toEqual(all(first));
    expect(r.serves).toEqual(first === "a" ? ["all", "none"] : ["none", "all"]);
    expect(R.reason(r.page, r.page.accounts[first === "a" ? 0 : 1], r.now0)).toBe("its week ends first");
    expect(r.cards[first === "a" ? 0 : 1]).toBe("Serves every Claude model first");
    expect(r.cards[first === "a" ? 1 : 0]).toBe(`Next in line after ${first}`);
    expect(r.page.accounts[first === "a" ? 1 : 0].name).toBe(other);
  }
});

test("when every model rests on the earlier account, the cards put everything on the other", async () => {
  const r = await read({ set: (a, b) => {
    a.week(24); b.week(48);
    for (const model of three) a.cool(model, 2);
  } });
  expect(r.goes).toEqual(all("b"));
  expect(r.serves).toEqual(["none", "all"]);
});

test("a high weekly or Fable meter moves nothing under the reset order", async () => {
  const r = await read({ set: (a, b) => { a.week(24); a.used(0.97, "allowed_warning"); b.week(48);
    a.c.model_quotas![FABLE]!.signals![prefix + "7d_oi-Utilization"] = "1"; } });
  expect(r.goes).toEqual(all("a"));
  expect(r.serves).toEqual(["all", "none"]);
});

test("equal weeks: the five-hour limit decides, then the Fable account", async () => {
  const five = await read({ set: (a, b) => { a.week(24); b.week(24); a.five(4); b.five(1); } });
  expect(five.serves).toEqual(["none", "all"]);
  expect(five.goes).toEqual(all("b"));
  const tie = await read({ set: (a, b) => { a.week(24); b.week(24); } });
  expect(tie.goes).toEqual(all("a"));
  expect(tie.serves).toEqual(["all", "none"]);
  const only = await read({ set: (_a, b) => b.week(24) });
  expect(only.goes).toEqual(all("b"));
  expect(only.serves).toEqual(["none", "all"]);
});

test("one model's quota is used: only that model moves", async () => {
  const fable = await read({ set: (a, b) => { a.week(24); a.fableOut(20); b.week(48); } });
  expect(fable.goes).toEqual({ [FABLE]: "b", [OPUS]: "a", [SONNET]: "a" });
  expect(fable.serves).toEqual([["Opus", "Sonnet"], ["Fable"]]);
  expect(fable.page.accounts[0].fable_until).toBe(fable.now0 + 20 * H);
  expect(fable.cards).toEqual(["Serves Opus and Sonnet only", "Serves Fable first; next in line after a for Opus and Sonnet"]);
  const opus = await read({ set: (a, b) => { a.week(48); b.week(24); b.cool(OPUS, 2); } });
  expect(opus.goes).toEqual({ [FABLE]: "b", [OPUS]: "a", [SONNET]: "b" });
  expect(opus.serves).toEqual([["Opus"], ["Fable", "Sonnet"]]);
  // Both refuse Fable: the plan leaves it where it is, and neither card claims it.
  const both = await read({ set: (a, b) => { a.week(24); a.fableOut(20); b.week(48); b.fableOut(40); } });
  expect(both.goes).toEqual(all("a"));
  expect(both.serves).not.toContain("all");
});

test("Fable refused on the account's own snapshot: the controller reports the refusal", async () => {
  // The refusal sits on the account's own snapshot only; the Fable meter the page draws says nothing of it.
  const r = await read({ set: (a, b) => { a.week(24); b.week(48); a.c.model_quotas = {}; a.c.quota!.signals![prefix + "7d_oi-Status"] = "rejected"; } });
  expect(r.goes).toEqual({ [FABLE]: "b", [OPUS]: "a", [SONNET]: "a" });
  expect(r.accounts[0].order.fable).toBe(true);
});

test("a family in two places is named by its models, on the routing and overview cards", async () => {
  const opus = await read({ models: five, set: (a, b) => { a.week(24); b.week(48); a.cool(OPUS, 2); } });
  expect(opus.goes).toEqual({ [FABLE]: "a", [FABLE1]: "a", [OPUS]: "b", [OPUS5]: "a", [SONNET]: "a" });
  expect(opus.serves).toEqual([["Fable", "Opus 5", "Sonnet"], ["Opus 5.5"]]);
  expect(opus.cards).toEqual(["Serves Fable, Opus 5 and Sonnet only", "Serves Opus 5.5 first; next in line after a for Fable, Opus 5 and Sonnet"]);
  const fable = await read({ models: five, set: (a, b) => { a.week(24); b.week(48); a.cool(FABLE1, 2); } });
  expect(fable.serves[1]).toEqual(["Fable 5.1"]);
  // Fable is refused on a, and b can take only one of the two.
  const part = await read({ models: five, set: (a, b) => { a.week(24); b.week(48); a.fableOut(20); b.cool(FABLE, 2); } });
  expect(part.serves[1]).toContain("Fable 5.1");
  const split = await read({ split: "fable-on-a", models: five, set: (_a, b) => b.cool(OPUS, 2) });
  expect(split.serves[0]).toContain("Opus 5.5");
  // The fixed split moves Fable only as a whole.
  const stuck = await read({ split: "fable-on-a", models: five, set: (a) => a.cool(FABLE1, 2) });
  expect(new Set([stuck.goes[FABLE], stuck.goes[FABLE1]])).toEqual(new Set(["a"]));
});

test("the fixed split with a limit on each side: the two limits as they are, never 'both accounts are out'", async () => {
  const r = await read({ split: "fable-on-a", set: (a, b) => { a.week(24); a.used(0.2); a.fableOut(20); b.week(48); b.used(0.96); } });
  expect(r.goes).toEqual(all("b"));
  expect([r.can("a", OPUS), r.can("a", FABLE)]).toEqual([true, false]);
  expect(r.serves).toEqual(["none", "all"]);
  expect(r.page.accounts[0].fable_until).toBe(r.now0 + 20 * H);
  // a over the early limit too, and allowed: Fable's refusal is what stops Fable, the account is not out.
  const over = await read({ split: "fable-on-a", set: (a, b) => { a.week(24); a.used(0.96); a.fableOut(20); b.week(48); } });
  expect(over.page.accounts[0].out).toBeNull();
  const both = await read({ split: "fable-on-a", set: (a, b) => { a.week(24); a.used(1); b.week(48); b.used(1); } });
  expect(both.serves).toEqual(["none", "none"]);
});

test("two limits on one account: the account pause and Fable reset have separate ends", async () => {
  // a's whole account cools down for an hour, and Fable is refused until hour 20: a is back in an hour, Fable is not.
  const cooled = (a: Tools, b: Tools) => { a.week(24); a.fableOut(20); a.cool(null, 1); b.week(48); };
  const split = await read({ split: "fable-on-a", set: cooled });
  expect([split.can("a", OPUS, split.now0 + H), split.can("a", FABLE, split.now0 + H), split.can("a", FABLE, split.now0 + 20 * H)]).toEqual([true, false, true]);
  const reset = await read({ set: cooled });
  for (const r of [split, reset]) {
    expect(r.page.accounts[0].out).toEqual({ why: "paused", until: r.now0 + H });
    expect(r.page.accounts[0].fable_until).toBe(r.now0 + 20 * H);
  }
  // The account's own limit ends last: its time covers Fable too.
  const longer = await read({ split: "fable-on-a", set: (a, b) => { cooled(a, b); a.cool(null, 30); } });
  expect(longer.page.accounts[0].out.until).toBe(longer.now0 + 30 * H);
  // The split's own early limit holds Fable back after the refusal ends.
  const early = await read({ split: "fable-on-a", set: (a, b) => { a.week(24); a.used(0.96); a.fableOut(20); b.week(48); } });
  expect(early.page.accounts[0].week).toBe(early.now0 + 24 * H);
  const both = await read({ split: "fable-on-a", set: (a, b) => { cooled(a, b); b.used(1); } });
  expect(both.serves).not.toContain("all");
  const bothReset = await read({ set: (a, b) => { cooled(a, b); b.used(1); } });
  for (const r of [both, bothReset]) expect(r.page.accounts[1].out.until).toBe(r.now0 + 48 * H);
});

test("an old Fable refusal is not the reason now: the controller counts one for five minutes", async () => {
  // a is idle since; the server keeps its reading as held, with the reset ahead.
  const set = (a: Tools, b: Tools) => { a.week(24); a.fableOut(20); a.readAgo(30); b.week(48); b.used(1); };
  for (const split of ["reset-first", "fable-on-a"] as const) {
    const r = await read({ split, set });
    expect(r.accounts[0].order.fable).toBe(false);
    expect(r.accounts[0].fable.held).toBe(true);
    expect(r.goes).toEqual(all("a"));
    expect(r.can("a", FABLE)).toBe(true);
    expect(r.serves).toEqual(["all", "none"]);
  }
});

test("a model pause does not extend a weekly stop, and an expired pause blocks nothing", async () => {
  const r = await read({ set: (a, b) => { a.week(1); a.used(1); a.cool(OPUS, 2); b.week(48); b.cool(null, -1); } });
  expect(r.page.accounts[0].out).toEqual({ why: "empty", until: r.now0 + H });
  expect(r.serves).toEqual(["none", "all"]);
});

test("one account out, and both out", async () => {
  const first = await read({ set: (a, b) => { a.week(24); a.used(1); b.week(48); } });
  expect(first.goes).toEqual(all("b"));
  expect(first.page.accounts[0].out).toEqual({ why: "empty", until: first.now0 + 24 * H });
  expect(first.serves).toEqual(["none", "all"]);
  const second = await read({ set: (a, b) => { a.week(24); b.week(48); b.used(1); } });
  expect(second.goes).toEqual(all("a"));
  expect(second.serves).toEqual(["all", "none"]);
  const both = await read({ set: (a, b) => { a.week(48); a.used(1); b.week(24); b.used(1); } });
  expect(both.goes).toEqual(all("b"));
  expect(both.serves).toEqual(["none", "none"]);
  // A cooldown still counts without a weekly reading.
  const unread = await read({ set: (a, b) => { a.week(24); b.cool(null, 1); b.c.quota = null; } });
  expect(unread.page.accounts[1].out.why).toBe("paused");
  expect(unread.goes).toEqual(all("a"));
});

test("no reset time known: the plan falls back to the fixed split, and the order says so", async () => {
  const r = await read();
  expect(r.goes).toEqual({ [FABLE]: "a", [OPUS]: "b", [SONNET]: "b" });
  expect(r.serves).toEqual([["Fable"], ["Opus", "Sonnet"]]);
  expect(r.cards).toEqual(["Serves Fable only", "Serves Opus and Sonnet first; next in line after a for Fable"]);
  const out = await read({ set: (_a, b) => b.cool(null, 2) });
  expect(out.page.accounts[1].out.until).toBe(out.now0 + 2 * H);
  expect(out.goes).toEqual(all("a"));
});

test("the stored weekly history does not count in partition mode, as for the controller: no call, no clock, no spill", async () => {
  // Both accounts are idle after a restart: no live reading, and a history in which b's week would reset first.
  const idle = (a: Tools, b: Tools) => { for (const t of [a, b]) { t.c.quota = null; t.c.model_quotas = {}; } };
  const past = (c: Observation) => ({ u: 0.4, status: "allowed", reset: Date.now() + (c.id === "b" ? 24 : 48) * H, observed_at: new Date(Date.now() - 48 * H).toISOString() });
  const none = { out: false, week: null, five: null, fable: false };
  for (const history of [async (c: Observation) => past(c), async () => { throw Error("store down"); }]) {
    const r = await read({ history, set: idle });
    expect(r.goes).toEqual({ [FABLE]: "a", [OPUS]: "b", [SONNET]: "b" });
    expect(r.serves).toEqual([["Fable"], ["Opus", "Sonnet"]]);
    expect(r.accounts.map((c: any) => c.order)).toEqual([none, none]);
    expect(r.asked).toEqual([]);
  }
  // Live clocks count, and the history is not asked for beside them.
  const live = await read({ history: async () => { throw Error("not asked"); }, set: (a, b) => { a.week(48); b.week(24); } });
  expect(live.asked).toEqual([]);
  expect(live.accounts.map((c: any) => c.order.week)).toEqual([48, 24].map((h) => live.now0 + h * H));
  // The older modes still read it; there too a failed read is no history.
  for (const mode of ["auto", "manual"]) {
    const kept = await read({ saved: mode, history: async (c) => past(c), set: idle });
    expect([mode, kept.accounts.map((c: any) => Math.round((c.order.week - kept.now0) / H))]).toEqual([mode, [48, 24]]);
    expect([mode, kept.asked]).toEqual([mode, ["a", "b"]]);
    const failed = await read({ saved: mode, history: async () => { throw Error("store down"); }, set: idle });
    expect([mode, failed.accounts.map((c: any) => c.order)]).toEqual([mode, [none, none]]);
  }
});

test("without reset times the order names the fallback and the cards still name the models", async () => {
  const r = await read();
  expect(R.orderWords(r.order, r.now0).since).toContain("no reset time is known now");
  expect(r.serves).toEqual([["Fable"], ["Opus", "Sonnet"]]);
});

test("the fixed split set by hand keeps its own words, also when it moves before a limit is full", async () => {
  const r = await read({ split: "fable-on-a", set: (a, b) => { a.week(24); b.week(48); } });
  expect(r.goes).toEqual({ [FABLE]: "a", [OPUS]: "b", [SONNET]: "b" });
  expect(R.orderWords(r.order, r.now0).name).toBe("Fable split");
  const near = await read({ split: "fable-on-a", set: (a, b) => { a.week(24); b.week(48); b.used(0.96); } });
  expect(near.serves).toEqual(["all", "none"]);
  expect(near.goes).toEqual(all("a"));
});

test("a saved state without the setting: the page says the rule the controller takes for it", async () => {
  const set = (a: Tools, b: Tools) => { a.week(24); b.week(48); };
  // An old file has the field nowhere: plan() runs the reset order, and so says the page.
  const none = await read({ set, store: (s) => { delete s.fableSplit; delete s.requested.fableSplit; } });
  expect(none.goes).toEqual(all("a"));
  expect(none.st.state.fableSplit).toBe("reset-first");
  expect(R.orderWords(none.order, none.now0).name).toBe("Soonest reset goes first");
});

test("off behaves as before, and the dialog describes the rule that will run", async () => {
  const off = await read({ mode: "off", set: (a, b) => { a.week(24); b.week(48); } });
  expect(off.st.applied).toBe("OFF");
  expect(off.cards).toEqual(Array(2).fill("Serves all Claude models by priority"));
  // Turning it on: the same accounts through the plan it will run.
  const on = await read({ set: (a, b) => { a.week(24); b.week(48); } });
  expect(on.goes).toEqual(all("a"));
  expect(off.order.off).toBe(true);
  expect(R.question(off.order)).toBe("Everything will go to the account whose week resets first. When it runs out, the other takes over.");
  expect(R.question(on.order)).toBe("Every model will use both accounts at normal priority. The account whose week resets first will no longer go first.");
});

test("a routing that is on but still holds old sessions says so, with what holds it back", async () => {
  const set = (a: Tools, b: Tools) => { a.week(24); b.week(48); };
  const notice = (r: any) => r.order.notice ?? "";
  expect(notice(await read({ set }))).toBe("");
  const reload = { from: "b", to: "a", retryAt: 0, failures: 0 };
  const waiting = "Sessions that are already open may stay on their old account for now.";
  expect(notice(await read({ set, reload }))).toBe(waiting);
  const held = await read({ set, reload: { ...reload, failures: 1, heldBack: "routing reload held back: a hub upgrade is unfinished" } });
  expect(held.st.applied).toBe("ON");
  expect(notice(held)).toBe(waiting + " The hub says: routing reload held back: a hub upgrade is unfinished.");
});

test("over many states, the order and cards all match the plan", async () => {
  const states: ((t: Tools) => void)[] = [() => {}, (t) => t.used(0.97, "allowed_warning"), (t) => t.used(1), (t) => t.cool(null, 1), (t) => t.fableOut(10),
    (t) => t.cool(OPUS, 3), (t) => t.cool(FABLE1, 3), (t) => { t.fableOut(10); t.readAgo(30); },
    // Two limits on one account, either one ending last.
    (t) => { t.cool(null, 1); t.fableOut(10); }, (t) => { t.cool(null, 15); t.fableOut(10); }, (t) => { t.cool(null, 1); t.used(1); },
    (t) => { t.used(0.97, "allowed_warning"); t.fableOut(10); }, (t) => { t.cool(null, 1); t.used(0.97, "allowed_warning"); }];
  const NAMES: Record<string, string[]> = { Fable: [FABLE, FABLE1], "Fable 5.2": [FABLE], "Fable 5.1": [FABLE1], Opus: [OPUS, OPUS5], "Opus 5.5": [OPUS], "Opus 5": [OPUS5], Sonnet: [SONNET], "Every model": five };
  const ids = (list: string) => list.split(/, | and /).flatMap((n) => { if (!NAMES[n]) throw Error("unknown name " + n); return NAMES[n]!; });
  let seen = 0;
  for (const split of ["reset-first", "fable-on-a"] as const) for (const [wa, wb] of [[24, 48], [48, 24], [null, null]] as const)
    for (const sa of states) for (const sb of states) {
      const r = await read({ split, models: five, set: (a, b) => { if (wa) a.week(wa); if (wb) b.week(wb); sa(a); sb(b); } });
      const check = (got: unknown, want: unknown) => expect([split, wa, wb, states.indexOf(sa), states.indexOf(sb), got])
        .toEqual([split, wa, wb, states.indexOf(sa), states.indexOf(sb), want]);
      if (split === "reset-first" && wa && wb && sa === states[0] && sb === states[0])
        check(r.goes, Object.fromEntries(five.map(m => [m, wa < wb ? "a" : "b"])));
      for (const [i, id] of ["a", "b"].entries()) {
        const here = five.filter((m) => r.goes[m] === id);
        const serving = r.serves[i] === "all" ? five : r.serves[i] === "none" ? [] : r.serves[i].flatMap(ids);
        check([...serving].sort(), five.filter(m => r.available(m) === id).sort());
        check(r.cards[i].startsWith("Next in line after"), here.length === 0);
        check(r.cards[i] === "Serves every Claude model first", here.length === 5);
        const card = /^Serves (.+?) (?:first; next in line after \w for (.+)|only)$/.exec(r.cards[i]);
        if (card) { check(ids(card[1]!).sort(), [...here].sort()); if (card[2]) check(ids(card[2]).some((m) => here.includes(m)), false); }
      }
      seen++;
    }
  expect(seen).toBe(6 * 13 * 13);
}, 60_000);

test("a low balance keeps serving until a pause or refusal, with Fable limited separately", async () => {
  for (const [condition, serves] of [
    ["allowed", ["all", "none"]],
    ["cooldown", ["none", "all"]],
    ["Fable refused", [["Opus", "Sonnet"], ["Fable"]]],
  ] as const) {
    const r = await read({ set: (a, b) => {
      a.week(24); b.week(48);
      a.used(0.96, "allowed_warning");
      for (const q of [a.c.quota!, a.c.model_quotas![FABLE]!]) {
        q.signals![prefix + "7d_oi-Utilization"] = "0.995";
        q.signals![prefix + "7d_oi-Status"] = condition === "Fable refused" ? "rejected" : "allowed";
      }
      if (condition === "cooldown") a.cool(null, 1);
    } });
    expect([condition, r.serves]).toEqual([condition, serves]);
  }
});
