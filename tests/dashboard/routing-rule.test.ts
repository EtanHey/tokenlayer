// The Routing page and the account cards say the rule that really runs. Every state here goes through the controller's
// real plan(), is written to a stand-in hub, and comes back through the real /api/state, /api/accounts and /api/overview;
// the sentences are then compared with what the plan did. A change of the rule breaks these tests, not the page.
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
runInContext(readFileSync("src/dashboard/model-families.js", "utf8"), routing);
runInContext(readFileSync("src/dashboard/routing.js", "utf8"), routing);
runInContext(readFileSync("src/dashboard/model-families.js", "utf8"), usage);
runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), usage);
const { RT } = routing, { TL } = usage;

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
    secret: "s", ch: { queryJSON: async () => [] } as any });
  const get = async (path: string) => (await handle(new Request("https://dash.test" + path, { headers: { "Tailscale-User-Login": "fixture" } }))).json();
  const st = await get("/api/state"), asked: string[] = [], history = hub.lastWeekly;
  // Only what /api/accounts itself asks of the history: /api/state goes through the controller's own observe().
  if (history) hub.lastWeekly = (c: Observation) => (asked.push(c.id), history(c));
  const accounts = await get("/api/accounts"), overview = await get("/api/overview");
  // What the plan does, per model: the highest-priority account that is not told to refuse it.
  const goes = Object.fromEntries(models.map((m) => [m, ["a", "b"].filter((id) => allowed(models, p.desired[id]!).includes(m))
    .sort((x, y) => (p.desired[y]!.priority ?? 0) - (p.desired[x]!.priority ?? 0))[0]]));
  const words = (over: any = {}, accts = accounts) => ({
    now: RT.nowLine({ applied: st.applied, mode: st.state.mode, split: st.state.fableSplit, limits: st.state.thresholds, accounts: accts,
      fableAccount: st.state.fableAccount, labelOf: (e: string) => e, now, read: { current: true }, ...over }) as string,
    lanes: RT.lanesNow(accts, "a", (e: string) => e, RT.ruleNow(over.split ?? st.state.fableSplit, accts))
      .map((l: any) => l.groups.map((g: any) => g.name + (g.from ? " from " + g.from : ""))),
  });
  const cards = (overview.accounts as any[]).map((c) => TL.servesWords(c, overview.routing, overview.accounts));
  const when = (h: number) => { const t = now + h * H; return RT.dayLong(t) === RT.dayLong(now) ? RT.hm(t) + " today"
    : new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", weekday: "short" }).format(t) + " " + RT.hm(t); };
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
  return { st, accounts, goes, words, cards, when, can, asked, now0: now, ...words() };
}
const all = (id: string) => ({ [FABLE]: id, [OPUS]: id, [SONNET]: id });

test("normal: everything is on the account whose week resets first, whichever account that is", async () => {
  for (const [first, other, ha, hb] of [["a", "b", 24, 48], ["b", "a", 48, 24]] as const) {
    const r = await read({ set: (a, b) => { a.week(ha); b.week(hb); } });
    expect(r.goes).toEqual(all(first));
    expect(r.now).toBe(`Now: normal. Everything is on ${first}, whose week resets first (${r.when(24)}).`);
    expect(r.lanes).toEqual(first === "a" ? [["Every model"], []] : [[], ["Every model"]]);
    expect(r.cards[first === "a" ? 0 : 1]).toBe("Serves every Claude model first");
    expect(r.cards[first === "a" ? 1 : 0]).toBe(`Next in line after ${first}`);
    expect(other).not.toBe(first);
  }
});

test("when every model rests on the earlier account, the line puts everything on the other", async () => {
  const r = await read({ set: (a, b) => {
    a.week(24); b.week(48);
    for (const model of three) a.cool(model, 2);
  } });
  expect(r.goes).toEqual(all("b"));
  expect(r.now).toStartWith("Now: everything is on b.");
});

test("a high weekly or Fable meter moves nothing under the reset order, and the line does not call it out", async () => {
  const r = await read({ set: (a, b) => { a.week(24); a.used(0.97, "allowed_warning"); b.week(48);
    a.c.model_quotas![FABLE]!.signals![prefix + "7d_oi-Utilization"] = "1"; } });
  expect(r.goes).toEqual(all("a"));
  expect(r.now).toBe(`Now: normal. Everything is on a, whose week resets first (${r.when(24)}).`);
});

test("equal weeks: the five-hour limit decides, then the Fable account", async () => {
  const five = await read({ set: (a, b) => { a.week(24); b.week(24); a.five(4); b.five(1); } });
  expect(five.goes).toEqual(all("b"));
  expect(five.now).toBe(`Now: normal. Everything is on b, whose five-hour limit resets first (${five.when(1)}); both weeks reset at the same time.`);
  const tie = await read({ set: (a, b) => { a.week(24); b.week(24); } });
  expect(tie.goes).toEqual(all("a"));
  expect(tie.now).toBe("Now: normal. Everything is on a, the Fable account; both accounts reset at the same time.");
  const only = await read({ set: (_a, b) => b.week(24) });
  expect(only.goes).toEqual(all("b"));
  expect(only.now).toBe(`Now: normal. Everything is on b, the only account with a known weekly reset (${only.when(24)}).`);
});

test("one model's quota is used: only that model moves, with its reason", async () => {
  const fable = await read({ set: (a, b) => { a.week(24); a.fableOut(20); b.week(48); } });
  expect(fable.goes).toEqual({ [FABLE]: "b", [OPUS]: "a", [SONNET]: "a" });
  expect(fable.now).toBe(`Now: a is out of Fable until ${fable.when(20)}, so Fable is on b. Everything else is on a, whose week resets first (${fable.when(24)}).`);
  expect(fable.lanes).toEqual([["Opus, Sonnet"], ["Fable from a"]]);
  expect(fable.cards).toEqual(["Serves Opus and Sonnet only", "Serves Fable first; next in line after a for Opus and Sonnet"]);
  const opus = await read({ set: (a, b) => { a.week(48); b.week(24); b.cool(OPUS, 2); } });
  expect(opus.goes).toEqual({ [FABLE]: "b", [OPUS]: "a", [SONNET]: "b" });
  expect(opus.now).toBe(`Now: b is out for Opus until ${opus.when(2)}, so Opus is on a. Everything else is on b, whose week resets first (${opus.when(24)}).`);
  // Both refuse Fable: the plan leaves it where it is, and the line does not call that normal.
  const both = await read({ set: (a, b) => { a.week(24); a.fableOut(20); b.week(48); b.fableOut(40); } });
  expect(both.goes).toEqual(all("a"));
  expect(both.now).toBe(`Now: everything is on a, whose week resets first (${both.when(24)}). a is out of Fable until ${both.when(20)}, and b can't take it now.`);
});

test("Fable refused on the account's own snapshot: said from the controller's evidence, with no made-up time", async () => {
  // The refusal sits on the account's own snapshot only; the Fable meter the page draws says nothing of it.
  const r = await read({ set: (a, b) => { a.week(24); b.week(48); a.c.model_quotas = {}; a.c.quota!.signals![prefix + "7d_oi-Status"] = "rejected"; } });
  expect(r.goes).toEqual({ [FABLE]: "b", [OPUS]: "a", [SONNET]: "a" });
  expect(r.now).toBe(`Now: a is out of Fable, so Fable is on b. Everything else is on a, whose week resets first (${r.when(24)}).`);
  // The evidence is gone from the answer: the move is said, no cause is made up.
  const bare = r.accounts.map((c: any) => ({ ...c, order: { ...c.order, fable: false } }));
  expect(r.words({}, bare).now).toStartWith("Now: Fable is on b. The hub moved it off a; its current readings don't say why. Everything else is on a,");
});

test("a family in two places is named by its models, on the now line, the lanes and the cards", async () => {
  const opus = await read({ models: five, set: (a, b) => { a.week(24); b.week(48); a.cool(OPUS, 2); } });
  expect(opus.goes).toEqual({ [FABLE]: "a", [FABLE1]: "a", [OPUS]: "b", [OPUS5]: "a", [SONNET]: "a" });
  expect(opus.now).toBe(`Now: a is out for Opus 5.5 until ${opus.when(2)}, so Opus 5.5 is on b. Everything else is on a, whose week resets first (${opus.when(24)}).`);
  expect(opus.lanes).toEqual([["Opus 5, Sonnet, Fable"], ["Opus 5.5 from a"]]);
  expect(opus.cards).toEqual(["Serves Fable, Opus 5 and Sonnet only", "Serves Opus 5.5 first; next in line after a for Fable, Opus 5 and Sonnet"]);
  const fable = await read({ models: five, set: (a, b) => { a.week(24); b.week(48); a.cool(FABLE1, 2); } });
  expect(fable.now).toStartWith(`Now: a is out for Fable 5.1 until ${fable.when(2)}, so Fable 5.1 is on b. Everything else is on a,`);
  // Fable is refused on a, and b can take only one of the two.
  const part = await read({ models: five, set: (a, b) => { a.week(24); b.week(48); a.fableOut(20); b.cool(FABLE, 2); } });
  expect(part.now).toBe(`Now: a is out of Fable until ${part.when(20)}, so Fable 5.1 is on b. Everything else is on a, whose week resets first (${part.when(24)}). a is out of Fable until ${part.when(20)}, and b can't take Fable 5.2 now.`);
  const split = await read({ split: "fable-on-a", models: five, set: (_a, b) => b.cool(OPUS, 2) });
  expect(split.now).toBe(`Now: b is out for Opus 5.5 until ${split.when(2)}, so Opus 5.5 is on a; Opus 5 and Sonnet stay on b.`);
  // The fixed split moves Fable only as a whole.
  const stuck = await read({ split: "fable-on-a", models: five, set: (a) => a.cool(FABLE1, 2) });
  expect(new Set([stuck.goes[FABLE], stuck.goes[FABLE1]])).toEqual(new Set(["a"]));
  expect(stuck.now).toBe(`Now: Fable is on a, everything else on b. a is out for Fable 5.1 until ${stuck.when(2)}; Fable moves only when every Fable model is out.`);
});

test("the fixed split with a limit on each side: the two limits as they are, never 'both accounts are out'", async () => {
  const r = await read({ split: "fable-on-a", set: (a, b) => { a.week(24); a.used(0.2); a.fableOut(20); b.week(48); b.used(0.96); } });
  expect(r.goes).toEqual(all("b"));
  expect([r.can("a", OPUS), r.can("a", FABLE)]).toEqual([true, false]);
  expect(r.now).toBe(`Now: a is out of Fable until ${r.when(20)}, and b has used 96% of its week (resets ${r.when(48)}). Everything goes to b first.`);
  // a over the early limit too, and allowed: Fable's refusal is what stops Fable, the account is not out.
  const over = await read({ split: "fable-on-a", set: (a, b) => { a.week(24); a.used(0.96); a.fableOut(20); b.week(48); } });
  expect(over.now).toStartWith(`Now: a is out of Fable until ${over.when(20)} and has used 96% of its week`);
  const both = await read({ split: "fable-on-a", set: (a, b) => { a.week(24); a.used(1); b.week(48); b.used(1); } });
  expect(both.now).toBe(`Now: both accounts are out (a until ${both.when(24)}, b until ${both.when(48)}). Everything tries b first.`);
});

test("two limits on one account: the time that is said is never before the last of them ends", async () => {
  // a's whole account cools down for an hour, and Fable is refused until hour 20: a is back in an hour, Fable is not.
  const cooled = (a: Tools, b: Tools) => { a.week(24); a.fableOut(20); a.cool(null, 1); b.week(48); };
  const split = await read({ split: "fable-on-a", set: cooled });
  expect(split.now).toBe(`Now: a is out until ${split.when(1)} and out of Fable until ${split.when(20)}, so Fable is on b.`);
  expect([split.can("a", OPUS, split.now0 + H), split.can("a", FABLE, split.now0 + H), split.can("a", FABLE, split.now0 + 20 * H)]).toEqual([true, false, true]);
  const reset = await read({ set: cooled });
  expect(reset.now).toBe(`Now: a is out until ${reset.when(1)} and out of Fable until ${reset.when(20)}, so everything is on b.`);
  // The account's own limit ends last: its time covers Fable too.
  const longer = await read({ split: "fable-on-a", set: (a, b) => { cooled(a, b); a.cool(null, 30); } });
  expect(longer.now).toBe(`Now: a is out until ${longer.when(30)}, so Fable is on b.`);
  // The split's own early limit holds Fable back after the refusal ends.
  const early = await read({ split: "fable-on-a", set: (a, b) => { a.week(24); a.used(0.96); a.fableOut(20); b.week(48); } });
  expect(early.now).toBe(`Now: a is out of Fable until ${early.when(20)} and has used 96% of its week (resets ${early.when(24)}), so Fable is on b.`);
  const both = await read({ split: "fable-on-a", set: (a, b) => { cooled(a, b); b.used(1); } });
  expect(both.now).toBe(`Now: a is out until ${both.when(1)} and out of Fable until ${both.when(20)}, and b is out until ${both.when(48)}. Everything tries b first.`);
  const bothReset = await read({ set: (a, b) => { cooled(a, b); b.used(1); } });
  expect(bothReset.now).toBe(`Now: a is out until ${bothReset.when(1)} and out of Fable until ${bothReset.when(20)}, and b is out until ${bothReset.when(48)}. Everything tries a first.`);
});

test("an old Fable refusal is not the reason now: the controller counts one for five minutes", async () => {
  // a is idle since; the server keeps its reading as held, with the reset ahead.
  const set = (a: Tools, b: Tools) => { a.week(24); a.fableOut(20); a.readAgo(30); b.week(48); b.used(1); };
  for (const split of ["reset-first", "fable-on-a"] as const) {
    const r = await read({ split, set });
    expect(r.accounts[0].fable.held).toBe(true);
    expect(r.goes).toEqual(all("a"));
    expect(r.can("a", FABLE)).toBe(true);
    expect(r.now).toBe(split === "reset-first" ? `Now: everything is on a, whose week resets first (${r.when(24)}). b is out until ${r.when(48)}, so it can't take over.`
      : `Now: b is out until ${r.when(48)}, so everything is on a.`);
  }
});

test("one account out, and both out", async () => {
  const first = await read({ set: (a, b) => { a.week(24); a.used(1); b.week(48); } });
  expect(first.goes).toEqual(all("b"));
  expect(first.now).toBe(`Now: a is out until ${first.when(24)}, so everything is on b.`);
  expect(first.lanes).toEqual([[], ["Every model from a"]]);
  const second = await read({ set: (a, b) => { a.week(24); b.week(48); b.used(1); } });
  expect(second.goes).toEqual(all("a"));
  expect(second.now).toBe(`Now: everything is on a, whose week resets first (${second.when(24)}). b is out until ${second.when(48)}, so it can't take over.`);
  const both = await read({ set: (a, b) => { a.week(48); a.used(1); b.week(24); b.used(1); } });
  expect(both.goes).toEqual(all("b"));
  expect(both.now).toBe(`Now: both accounts are out (b until ${both.when(24)}, a until ${both.when(48)}). Everything tries b first.`);
  // A cooldown on an account with no weekly reading: out, but no time, since its week may hold it back for longer.
  const unread = await read({ set: (a, b) => { a.week(24); b.cool(null, 1); b.c.quota = null; } });
  expect(unread.goes).toEqual(all("a"));
  expect(unread.now).toBe(`Now: everything is on a, the only account with a known weekly reset (${unread.when(24)}). b is out, so it can't take over.`);
});

test("no reset time known: the plan falls back to the fixed split, and the line opens with that", async () => {
  const r = await read();
  expect(r.goes).toEqual({ [FABLE]: "a", [OPUS]: "b", [SONNET]: "b" });
  expect(r.now).toBe("Now: no reset time is known, so Fable is on a and everything else on b.");
  expect(r.lanes).toEqual([["Fable"], ["Opus, Sonnet"]]);
  expect(r.cards).toEqual(["Serves Fable only", "Serves Opus and Sonnet first; next in line after a for Fable"]);
  const out = await read({ set: (_a, b) => b.cool(null, 2) });
  expect(out.goes).toEqual(all("a"));
  expect(out.now).toBe(`Now: no reset time is known, so Fable goes to a first and everything else to b first. b is out until ${out.when(2)}, so everything is on a.`);
});

test("the stored weekly history does not count in partition mode, as for the controller: no call, no clock, no spill", async () => {
  // Both accounts are idle after a restart: no live reading, and a history in which b's week would reset first.
  const idle = (a: Tools, b: Tools) => { for (const t of [a, b]) { t.c.quota = null; t.c.model_quotas = {}; } };
  const past = (c: Observation) => ({ u: 0.4, status: "allowed", reset: Date.now() + (c.id === "b" ? 24 : 48) * H, observed_at: new Date(Date.now() - 48 * H).toISOString() });
  const none = { out: false, week: null, five: null, fable: false };
  for (const history of [async (c: Observation) => past(c), async () => { throw Error("store down"); }]) {
    const r = await read({ history, set: idle });
    expect(r.goes).toEqual({ [FABLE]: "a", [OPUS]: "b", [SONNET]: "b" });
    expect(r.now).toBe("Now: no reset time is known, so Fable is on a and everything else on b.");
    expect(r.lanes).toEqual([["Fable"], ["Opus, Sonnet"]]);
    expect(r.accounts.map((c: any) => c.order)).toEqual([none, none]);
    expect(r.asked).toEqual([]);
  }
  // Live clocks count, and the history is not asked for beside them.
  const live = await read({ history: async () => { throw Error("not asked"); }, set: (a, b) => { a.week(48); b.week(24); } });
  expect(live.asked).toEqual([]);
  expect(live.accounts.map((c: any) => c.order.week)).toEqual([48, 24].map((h) => live.now0 + h * H));
  expect(live.now).toBe(`Now: normal. Everything is on b, whose week resets first (${live.when(24)}).`);
  // The older modes still read it; there too a failed read is no history.
  for (const mode of ["auto", "manual"]) {
    const kept = await read({ saved: mode, history: async (c) => past(c), set: idle });
    expect([mode, kept.accounts.map((c: any) => Math.round((c.order.week - kept.now0) / H))]).toEqual([mode, [48, 24]]);
    expect([mode, kept.asked]).toEqual([mode, ["a", "b"]]);
    const failed = await read({ saved: mode, history: async () => { throw Error("store down"); }, set: idle });
    expect([mode, failed.accounts.map((c: any) => c.order)]).toEqual([mode, [none, none]]);
  }
});

test("a server that does not send the reset times: the page says who serves, and that it cannot say why", async () => {
  const r = await read();
  expect(r.words({}, r.accounts.map((c: any) => ({ ...c, order: undefined }))).now)
    .toBe("Now: Fable is on a, Opus and Sonnet are on b. The reset times could not be read, so this page can't say why.");
});

test("the fixed split set by hand keeps its own words, also when it moves before a limit is full", async () => {
  const r = await read({ split: "fable-on-a", set: (a, b) => { a.week(24); b.week(48); } });
  expect(r.goes).toEqual({ [FABLE]: "a", [OPUS]: "b", [SONNET]: "b" });
  expect(r.now).toBe("Now: normal. Fable is on a, everything else on b.");
  expect(RT.ruleLine("fable-on-a", "a", "b")).toBe("Automatic: Fable goes to a first, everything else to b first. When one runs out, the other takes over.");
  const near = await read({ split: "fable-on-a", set: (a, b) => { a.week(24); b.week(48); b.used(0.96); } });
  expect(near.goes).toEqual(all("a"));
  expect(near.now).toBe(`Now: b has used 96% of its week (resets ${near.when(48)}), so everything is on a.`);
});

test("a saved state without the setting: the page says the rule the controller takes for it", async () => {
  const set = (a: Tools, b: Tools) => { a.week(24); b.week(48); };
  // An old file has the field nowhere: plan() runs the reset order, and so says the page.
  const none = await read({ set, store: (s) => { delete s.fableSplit; delete s.requested.fableSplit; } });
  expect(none.goes).toEqual(all("a"));
  expect(none.st.state.fableSplit).toBe("reset-first");
  expect(none.now).toBe(`Now: normal. Everything is on a, whose week resets first (${none.when(24)}).`);
  // A server that does not send the field at all: who serves is known, why is not.
  expect(none.words({ split: undefined }).now).toBe("Now: everything is on a. The hub did not say which rule it uses, so this page can't say why.");
  expect(RT.ruleLine(undefined, "a", "b")).toBe("Automatic: the hub did not say which rule it uses.");
  expect(RT.powerWords(true, undefined, null, "a", "b")).toBe("The hub did not say which rule this turns on.");
});

test("off behaves as before, and the dialog describes the rule that will run", async () => {
  const off = await read({ mode: "off", set: (a, b) => { a.week(24); b.week(48); } });
  expect(off.st.applied).toBe("OFF");
  expect(off.now).toBe("Now: the split is off, so both accounts serve every model.");
  expect(off.cards).toEqual(Array(2).fill("Serves all Claude models by priority"));
  // Turning it on: the same accounts through the plan it will run.
  const on = await read({ set: (a, b) => { a.week(24); b.week(48); } });
  expect(on.goes).toEqual(all("a"));
  const reset = "everything goes to the account whose week resets first. When it runs out, the other takes over.";
  expect(RT.ruleLine(off.st.state.fableSplit, "a", "b", true)).toBe("When on: " + reset);
  expect(RT.powerWords(true, off.st.state.fableSplit, RT.ruleNow("reset-first", off.accounts), "a", "b"))
    .toBe("Everything will go to the account whose week resets first. When it runs out, the other takes over.");
  expect(RT.powerWords(true, "reset-first", "no-clock", "a", "b")).toEndWith("No reset time is known now. Until one is, Fable goes to a first and everything else to b first.");
  expect(RT.powerWords(false, "reset-first", "reset", "a", "b")).toBe("Every model will use both accounts at normal priority. The account whose week resets first will no longer go first.");
});

test("a routing that is on but still holds old sessions says so, with what holds it back", async () => {
  const set = (a: Tools, b: Tools) => { a.week(24); b.week(48); };
  const notice = (r: any) => RT.noticeWords(r.st.applied, r.st.reason);
  expect(notice(await read({ set }))).toBe("");
  const reload = { from: "b", to: "a", retryAt: 0, failures: 0 };
  const waiting = "Sessions that are already open may stay on their old account for now: the hub has not released them yet.";
  expect(notice(await read({ set, reload }))).toBe(waiting);
  const held = await read({ set, reload: { ...reload, failures: 1, heldBack: "routing reload held back: a hub upgrade is unfinished" } });
  expect(held.st.applied).toBe("ON");
  expect(notice(held)).toBe(waiting + " The hub says: routing reload held back: a hub upgrade is unfinished.");
  expect(RT.noticeWords("UNKNOWN", "routing not confirmed")).toBe("The hub says: routing not confirmed");
});

test("over many states, the rule line, the now line, the lanes and the cards all match the plan", async () => {
  const states: ((t: Tools) => void)[] = [() => {}, (t) => t.used(0.97, "allowed_warning"), (t) => t.used(1), (t) => t.cool(null, 1), (t) => t.fableOut(10),
    (t) => t.cool(OPUS, 3), (t) => t.cool(FABLE1, 3), (t) => { t.fableOut(10); t.readAgo(30); },
    // Two limits on one account, either one ending last.
    (t) => { t.cool(null, 1); t.fableOut(10); }, (t) => { t.cool(null, 15); t.fableOut(10); }, (t) => { t.cool(null, 1); t.used(1); },
    (t) => { t.used(0.97, "allowed_warning"); t.fableOut(10); }, (t) => { t.cool(null, 1); t.used(0.97, "allowed_warning"); }];
  const NAMES: Record<string, string[]> = { Fable: [FABLE, FABLE1], "Fable 5.2": [FABLE], "Fable 5.1": [FABLE1], Opus: [OPUS, OPUS5], "Opus 5.5": [OPUS], "Opus 5": [OPUS5], Sonnet: [SONNET], "Every model": five };
  const ids = (list: string) => list.split(/, | and /).flatMap((n) => { if (!NAMES[n]) throw Error("unknown name " + n); return NAMES[n]!; });
  let seen = 0, timedClauses = 0;
  for (const split of ["reset-first", "fable-on-a"] as const) for (const [wa, wb] of [[24, 48], [48, 24], [null, null]] as const)
    for (const sa of states) for (const sb of states) {
      const r = await read({ split, models: five, set: (a, b) => { if (wa) a.week(wa); if (wb) b.week(wb); sa(a); sb(b); } });
      // The no-clock lead says the fixed split's homes; what follows it says where things are.
      const text = r.now.replace(/^Now: no reset time is known, so Fable goes.*?everything else to \w first\. /, "Now: ");
      const tag = `${split} ${wa}/${wb} ${states.indexOf(sa)}/${states.indexOf(sb)}: ${r.now}`, check = (got: unknown, want: unknown) => expect([tag, got]).toEqual([tag, want]);
      const timed = split === "reset-first" && r.accounts.some((c: any) => c.order.week !== null);
      check(RT.ruleNow(split, r.accounts), timed ? "reset" : split === "reset-first" ? "no-clock" : "split");
      // Every state here has a visible cause, so the page never has to say it does not know, and never says "not confirmed".
      check(/don't say why|can't say why|not confirmed/.test(r.now), false);
      // "everything is on X" (or "tries X") only when the plan sends every model there, and always then under the reset order.
      const one = new Set(Object.values(r.goes)).size === 1 ? r.goes[FABLE] : null;
      const said = /(?:[Ee]verything (?:is on|tries|goes to)) (\w)\b/.exec(text)?.[1] ?? null;
      if (timed || said) check(said, one);
      // "Opus 5.5 is on X": exactly there, and the name covers no model that is elsewhere.
      for (const [, list, id] of text.matchAll(/((?:Fable|Opus|Sonnet)[\w. ,]*?) (?:is|are|stays?) on (\w)\b/g)) for (const m of ids(list!)) check([m, r.goes[m]], [m, id]);
      // An account that serves a model, or could by plan(), is never called out; nor is it out of a model it can take.
      const both = /[Bb]oth accounts are out/.test(r.now);
      for (const id of ["a", "b"]) {
        const able = five.filter((m) => r.can(id, m));
        if (both || new RegExp(`\\b${id} is out(?! of| for)`).test(r.now)) check([id, able], [id, []]);
        if (new RegExp(`\\b${id} is out of Fable`).test(r.now)) check([id, able.filter((m) => /fable/.test(m))], [id, []]);
        for (const [, list] of r.now.matchAll(new RegExp(`\\b${id} is out for ([\\w. ,]+?)(?= until|, so|, and|;|\\. )`, "g"))) check([id, ids(list!).filter((m) => able.includes(m))], [id, []]);
      }
      // The last time said of an account is when the models the sentence is about can go there again, by plan(), and not a
      // minute sooner. A clause that ends in a limit with no known end promises nothing.
      for (const id of ["a", "b"]) {
        const [, clause] = new RegExp(`\\b${id} ((?:is out|has used) .*?|until .*?)(?=, so |, but |, and [ab] |, [ab] until |;|\\)\\. |\\. |\\.$)`).exec(text) ?? [];
        if (!clause || !/(?:until [\w: ]+|\(resets [^)]+\))$/.test(clause)) continue;
        const ends = [1, 3, 10, 15, 24, 48].filter((h) => clause.includes(r.when(h))), at = r.now0 + Math.max(...ends) * H;
        check([clause, ends.length > 0], [clause, true]);
        const named = /is out for ([\w. ,]+?) until/.exec(clause)?.[1];
        const lane = named ? ids(named) : /^is out of Fable/.test(clause) ? five.slice(0, 2) : timed ? five : five.filter((m) => /fable/.test(m) === (id === "a"));
        // A cooldown of one model alone is said by its own name, never as the end of the whole lane's.
        const about = named ? lane : lane.filter((m) => !r.accounts[id === "a" ? 0 : 1].cooldowns.some((c: any) => c.model_key === m && Date.parse(c.retry_at) > at));
        check([clause, about.filter((m) => !r.can(id, m, at))], [clause, []]);
        check([clause, lane.some((m) => !r.can(id, m, at - 60_000))], [clause, true]);
        timedClauses++;
      }
      // The rule line: with nothing out, the reset order means the earliest week takes every model.
      if (timed && sa === states[0] && sb === states[0]) check(one, wa! < wb! ? "a" : "b");
      for (const [i, id] of ["a", "b"].entries()) {
        const here = five.filter((m) => r.goes[m] === id);
        check(r.lanes[i].flatMap((g: string) => ids(g.split(" from ")[0]!)).sort(), [...here].sort());
        check(r.cards[i].startsWith("Next in line after"), here.length === 0);
        check(r.cards[i] === "Serves every Claude model first", here.length === 5);
        const card = /^Serves (.+?) (?:first; next in line after \w for (.+)|only)$/.exec(r.cards[i]);
        if (card) { check(ids(card[1]!).sort(), [...here].sort()); if (card[2]) check(ids(card[2]).some((m) => here.includes(m)), false); }
      }
      seen++;
    }
  expect(seen).toBe(6 * 13 * 13);
  expect(timedClauses).toBeGreaterThan(500);
}, 60_000); // About 3 s alone; a busy machine passed the default 5 s.
