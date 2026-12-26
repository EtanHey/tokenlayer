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
import { fakeHub, models, state } from "../fable/fixtures";

const globals = { Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, RegExp, isNaN, isFinite, Promise, Error, setTimeout, clearTimeout };
const routing: any = createContext({ ...globals }), usage: any = createContext({ ...globals });
runInContext(readFileSync("src/dashboard/model-families.js", "utf8"), routing);
runInContext(readFileSync("src/dashboard/routing.js", "utf8"), routing);
runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), usage);
const { RT } = routing, { TL } = usage;

const [FABLE, OPUS, SONNET] = models as [string, string, string];
const H = 3600_000, prefix = "Anthropic-Ratelimit-Unified-";
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

type Scene = { split?: "reset-first" | "fable-on-a"; mode?: "partition" | "off"; reload?: State["reload"];
  history?: () => Promise<any>; set?: (a: Tools, b: Tools) => void };
type Tools = { c: Observation; week(hours: number): void; five(hours: number): void; used(share: number, status?: string): void;
  fableOut(hours: number): void; cool(model: string | null, hours: number): void };

/** One scene, read the way the page reads it. a is the Fable account. */
async function read(scene: Scene = {}) {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const hub: any = { ...fakeHub(), ...(scene.history ? { lastWeekly: scene.history } : {}) };
  const tools = (c: Observation): Tools => {
    c.quota = structuredClone(c.quota);
    const signals = c.quota!.signals! as Record<string, string>, at = (h: number) => String((now + h * H) / 1000);
    c.model_quotas = { [FABLE]: structuredClone(c.quota!) };
    return { c, week: (h) => { signals[prefix + "7d-Reset"] = at(h); }, five: (h) => { signals[prefix + "5h-Reset"] = at(h); },
      used: (share, status = share >= 1 ? "rejected" : "allowed") => { signals[prefix + "7d-Utilization"] = String(share); signals[prefix + "7d-Status"] = status; },
      fableOut: (h) => [signals, c.model_quotas![FABLE]!.signals!].forEach((x) => Object.assign(x, { [prefix + "7d_oi-Utilization"]: "1", [prefix + "7d_oi-Status"]: "rejected", [prefix + "7d_oi-Reset"]: at(h) })),
      cool: (model, h) => { c.cooldowns = [...(c.cooldowns ?? []), { scope: model ? "model" : "credential", model_key: model ?? "", retry_at: new Date(now + h * H).toISOString() }]; } };
  };
  scene.set?.(tools(hub.obs[0]), tools(hub.obs[1]));
  const s = { ...state(), mode: scene.mode ?? "partition", fableSplit: scene.split ?? "reset-first", ...(scene.reload ? { reload: scene.reload } : {}) } as State;
  const p = plan(s, hub.obs, now);
  for (const id of ["a", "b"]) await hub.patch(id, p.desired[id]);
  const dir = mkdtempSync(tmpdir() + "/routing-rule-");
  dirs.push(dir);
  writeFileSync(dir + "/state.json", JSON.stringify(s));
  const handle = createHandler({ hub, path: dir + "/state.json", events: dir + "/events.jsonl", logins: ["fixture"], origin: "https://dash.test",
    secret: "s", ch: { queryJSON: async () => [] } as any });
  const get = async (path: string) => (await handle(new Request("https://dash.test" + path, { headers: { "Tailscale-User-Login": "fixture" } }))).json();
  const [st, accounts, overview] = [await get("/api/state"), await get("/api/accounts"), await get("/api/overview")];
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
  return { st, accounts, goes, words, cards, when, ...words() };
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

test("Fable moved for a reason the page's readings do not show: the move is said, no cause is made up", async () => {
  // The refusal sits on the account's own snapshot only; the page reads Fable from the model's snapshot.
  const r = await read({ set: (a, b) => { a.week(24); b.week(48); a.c.model_quotas = {}; a.c.quota!.signals![prefix + "7d_oi-Status"] = "rejected"; } });
  expect(r.goes).toEqual({ [FABLE]: "b", [OPUS]: "a", [SONNET]: "a" });
  expect(r.now).toStartWith("Now: Fable is on b. The hub moved it off a; its current readings don't say why. Everything else is on a,");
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

test("a reset known only from history counts, as it does for the controller", async () => {
  const last = { u: 0.4, status: "allowed", reset: Date.now() + 24 * H, observed_at: new Date(Date.now() - 48 * H).toISOString() };
  const idle = (t: Tools) => { t.c.quota = null; t.c.model_quotas = {}; };
  const known = await read({ history: async () => last, set: (a, b) => { idle(a); idle(b); } });
  expect(known.accounts.map((c: any) => c.order)).toEqual(Array(2).fill({ out: false, week: last.reset, five: null }));
  // The history could not be read: the page does not know which rule is in force, and says so.
  const failed = await read({ history: async () => { throw Error("store down"); }, set: (a, b) => { idle(a); idle(b); } });
  expect(failed.accounts.map((c: any) => c.order)).toEqual([null, null]);
  expect(failed.now).toBe("Now: Fable is on a, Opus and Sonnet are on b. The reset times could not be read, so this page can't say why.");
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

test("a state without the setting: the page says who serves, and that it cannot say why", async () => {
  const r = await read({ set: (a, b) => { a.week(24); b.week(48); } });
  expect(r.words({ split: undefined }).now).toBe("Now: everything is on a. The hub did not say which rule it uses, so this page can't say why.");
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
  const states: ((t: Tools) => void)[] = [() => {}, (t) => t.used(0.97, "allowed_warning"), (t) => t.used(1), (t) => t.cool(null, 1), (t) => t.fableOut(10), (t) => t.cool(OPUS, 3)];
  let seen = 0;
  for (const split of ["reset-first", "fable-on-a"] as const) for (const [wa, wb] of [[24, 48], [48, 24], [null, null]] as const)
    for (const sa of states) for (const sb of states) {
      const r = await read({ split, set: (a, b) => { if (wa) a.week(wa); if (wb) b.week(wb); sa(a); sb(b); } });
      const tag = `${split} ${wa}/${wb} ${states.indexOf(sa)}/${states.indexOf(sb)}: ${r.now}`;
      const timed = split === "reset-first" && r.accounts.some((c: any) => c.order.week !== null);
      expect([tag, RT.ruleNow(split, r.accounts)]).toEqual([tag, timed ? "reset" : split === "reset-first" ? "no-clock" : "split"]);
      // Every state here has a visible cause, so the page never has to say it does not know, and never says "not confirmed".
      expect([tag, /don't say why|can't say why|not confirmed/.test(r.now)]).toEqual([tag, false]);
      // "everything is on X" (or "tries X") only when the plan sends every model there, and always then under the reset
      // order (the fixed split says "Fable is on b" when Fable joins the rest there).
      const one = new Set(Object.values(r.goes)).size === 1 ? r.goes[FABLE] : null;
      const said = /(?:[Ee]verything (?:is on|tries)) (\w)\b/.exec(r.now)?.[1] ?? null;
      if (timed || said) expect([tag, said]).toEqual([tag, one]);
      // The rule line: with nothing out, the reset order means the earliest week takes every model.
      if (timed && sa === states[0] && sb === states[0]) expect(r.goes).toEqual(all(wa! < wb! ? "a" : "b"));
      for (const [i, id] of ["a", "b"].entries()) {
        const here = models.filter((m) => r.goes[m] === id);
        const names = r.lanes[i].flatMap((g: string) => g.split(" from ")[0] === "Every model" ? ["Fable", "Opus", "Sonnet"] : g.split(" from ")[0]!.split(", ")).sort();
        expect([tag, names]).toEqual([tag, here.map((m) => m.split("-")[1]!.replace(/^./, (x) => x.toUpperCase())).sort()]);
        expect([tag, r.cards[i].startsWith("Next in line after")]).toEqual([tag, here.length === 0]);
        expect([tag, r.cards[i] === "Serves every Claude model first"]).toEqual([tag, here.length === 3]);
      }
      seen++;
    }
  expect(seen).toBe(216);
});
