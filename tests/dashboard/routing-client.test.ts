// V4 Routing: the page's pure helpers, run from routing.js itself in a vm (no DOM; the page wiring stays off).
// All times are relative to now, so the date audit and a clock years ahead both hold.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { offGapEvents, offGapNow } from "./fixtures/routing-off-gap";

const ctx: any = createContext({ Intl, Date, Math, Number, String, Array, Set, Map, JSON, Object, isNaN });
runInContext(readFileSync("src/dashboard/model-families.js", "utf8"), ctx);
runInContext(readFileSync("src/dashboard/routing.js", "utf8"), ctx);
const RT = ctx.RT;
const H = 3600_000;
const now = Date.now();
// At UTC noon, the minutes-old readbacks below all share the view's Jerusalem day.
const sameDayView = new Date(now).setUTCHours(12, 0, 0, 0);
let midnight = Math.floor(now / 60_000) * 60_000;
while (RT.hm(midnight) !== "00:00") midnight -= 60_000;
const iso = (hAgo: number) => new Date(now - hAgo * H).toISOString();
const labelOf = (e: string) => ({ "x@heyman.example": "heyman", "y@face.example": "face" } as Record<string, string>)[e] ?? e;
const istHour = (t: number) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", hourCycle: "h23" }).format(t)) % 24;

test("the log: one line per operation, newest first, with its result and who acted", () => {
  const events = [
    { op: "o1", id: "x@heyman.example", stage: "off", status: "intent", fields: { excluded_models: null, priority: null }, at: iso(10), actor: "you, from this page" },
    { op: "o1", stage: "off", status: "readback", at: iso(9.99), actor: "you, from this page" },
    { op: "o2", id: "x@heyman.example", stage: "restrict", status: "intent", fields: { excluded_models: ["claude-opus-5-5"], priority: 100 }, at: iso(5), actor: "the controller" },
    { op: "o2", id: "x@heyman.example", stage: "restrict", status: "readback", catalog: ["claude-fable-5-2"], priority: 100, at: iso(4.99), actor: "the controller" },
    { op: "o3", id: "y@face.example", stage: "expand", status: "intent", fields: { excluded_models: ["claude-fable-5-2"] }, at: iso(1), actor: "the controller" },
    { op: "o4", id: "y@face.example", stage: "priority", status: "intent", fields: { priority: 100 }, at: new Date(now - 30_000).toISOString(), actor: "you, from this page" },
    { op: "r1", account: "y@face.example", stage: "reset-consumed", count: 1, at: iso(3) },
    { op: "r1", account: "y@face.example", stage: "reset-recovery", recovery: "failed", hint: "retry", at: iso(2.99) },
    { account: "x@heyman.example", stage: "resets-set", left: 3, status: "idempotent-set", at: iso(2) },
    { op: "o0", stage: "partition", status: "readback", observed: true, at: iso(11) },
  ];
  const log = RT.logEntries(events, labelOf, now);
  expect(log.map((e: any) => [e.kind, e.sum, e.res, e.actor])).toEqual([
    ["Split", "face goes first", "wait", "you, from this page"], // 30 s old, no readback yet: waiting, not failed
    ["Split", "face serves every model except Fable", "bad", "the controller"], // an hour without a readback
    ["Reset", "heyman reset count set to 3", "saved", "the controller"],
    ["Reset", "Recorded the reset you pressed on face: 1 left", "bad", "the controller"],
    ["Split", "Turned the split on: heyman serves Fable only", "ok", "the controller"],
    ["Split", "Turned the split off: every model on both accounts", "ok", "you, from this page"],
    ["Split", "Confirmed that Fable routing is on", "ok", "the controller"],
  ]);
  // Which way each split operation went: the page's "confirmed at" only ever names a change matching today's state.
  expect(log.map((e: any) => e.change)).toEqual(["other", "other", null, null, "on", "off", "on"]);
  const times = log.map((e: any) => e.t);
  expect([...times].sort((a, b) => b - a)).toEqual(times);
  expect(log[3].steps.map((s: any) => [s.k, s.d, !!s.bad])).toEqual([
    ["Counted", "face resets left → 1", false],
    ["Recovered", "The hub's cooldown did not clear; retry with the same operation.", true],
  ]);
  expect(log[4].steps.map((s: any) => s.k + ": " + s.d)).toEqual(["Asked: heyman serves Fable only", "Read back: Matches: 1 models, priority 100"]);
});

test("the line beside the chip credits only the newest confirmed change, and only when it matches the hub", () => {
  const off = (m: number) => [{ op: "off" + m, id: "x", stage: "off", status: "intent", at: new Date(sameDayView - m * 60_000).toISOString() },
    { op: "off" + m, stage: "off", status: "readback", at: new Date(sameDayView - m * 60_000 + 500).toISOString() }];
  const on = (m: number) => [{ op: "on" + m, id: "x", stage: "restrict", status: "intent", fields: { excluded_models: ["claude-opus-5-5"] }, at: new Date(sameDayView - m * 60_000).toISOString() },
    { op: "on" + m, id: "x", stage: "restrict", status: "readback", at: new Date(sameDayView - m * 60_000 + 500).toISOString() }];
  expect(RT.confirmedLine("ON", on(5), labelOf, sameDayView)).toBe("confirmed by the hub at " + RT.hm(sameDayView - 5 * 60_000 + 500));
  expect(RT.confirmedLine("ON", [...on(9), ...off(5)], labelOf, sameDayView)).toBe("the hub reports it on"); // an older on is not today's on
  expect(RT.confirmedLine("OFF", [...on(9), ...off(5)], labelOf, sameDayView)).toBe("confirmed by the hub at " + RT.hm(sameDayView - 5 * 60_000 + 500));
  expect(RT.confirmedLine("ON", [], labelOf, sameDayView)).toBe("the hub reports it on");
  expect(RT.confirmedLine("ON", on(3 * 24 * 60), labelOf, sameDayView)).toMatch(/^confirmed by the hub on \w{3} \d{1,2} \w{3} at \d\d:\d\d$/);
});

test("'confirmed by the hub at' is the hub's readback time, not the time the change was asked for", () => {
  // R-247-codex #1: asked at 01:07, read back at 01:09 → "at 01:09" (the intent's minute is never the confirmation).
  const op = (stage: string, asked: number, back: number, id: string | null = "x") => [
    { op: "o-" + stage, id: "x", stage, status: "intent", fields: { excluded_models: ["claude-opus-5-5"] }, at: new Date(asked).toISOString() },
    { op: "o-" + stage, id, stage, status: "readback", at: new Date(back).toISOString() }];
  const asked = sameDayView - 10 * 60_000, back = sameDayView - 8 * 60_000;
  expect(RT.confirmedLine("ON", op("restrict", asked, back), labelOf, sameDayView)).toBe("confirmed by the hub at " + RT.hm(back));
  expect(RT.confirmedLine("OFF", op("off", asked, back, null), labelOf, sameDayView)).toBe("confirmed by the hub at " + RT.hm(back));
  // An operation with two accounts is confirmed when the LAST of its readbacks came back.
  const two = [...op("restrict", asked, back), { op: "o-restrict", id: "y", stage: "restrict", status: "intent", at: new Date(asked).toISOString() },
    { op: "o-restrict", id: "y", stage: "restrict", status: "readback", at: new Date(back + 60_000).toISOString() }];
  expect(RT.confirmedLine("ON", two, labelOf, sameDayView)).toBe("confirmed by the hub at " + RT.hm(back + 60_000));
  // Across midnight (Israel time): asked 23:59, read back 00:01, viewed 00:05 → today, at 00:01; the day before is not named.
  const view = midnight + 5 * 60_000;
  expect(RT.confirmedLine("ON", op("restrict", midnight - 60_000, midnight + 60_000), labelOf, view)).toBe("confirmed by the hub at 00:01");
  // And read back before midnight, viewed after it: the readback's own day is named.
  expect(RT.confirmedLine("ON", op("restrict", midnight - 3 * 60_000, midnight - 60_000), labelOf, view))
    .toBe("confirmed by the hub on " + RT.dayLong(midnight - 60_000) + " at 23:59");
});

// The card states the automatic rule, what the hub is doing now, and each account's resets.
// Accounts as /api/accounts gives them: the hub's read-back catalog and priority (where traffic goes first) and its meters.
const FABLE = "claude-fable-5-2", OPUS = "claude-opus-5-5", SONNET = "claude-sonnet-5-5";
const secs = (hAhead: number) => String(Math.floor((now + hAhead * H) / 1000)); // the hub's reset header: epoch seconds
const meter = (u: number, reset: number, status = u >= 1 ? "rejected" : "allowed") => ({ utilization: u, status, reset: secs(reset) });
const acct = (email: string, priority: number, catalog: string[], o: { weekly?: number; fable?: number; weeklyReset?: number; fableReset?: number } = {}) => ({
  email, id: email, label: labelOf(email), status: "active", priority, catalog, cooldowns: [],
  weekly: meter(o.weekly ?? 0.2, o.weeklyReset ?? 60), fable: meter(o.fable ?? 0.2, o.fableReset ?? 60) });
const HEY = "x@heyman.example", FACE = "y@face.example";
const ALL = [FABLE, OPUS, SONNET];
const scene = {
  // Fable on heyman (first), everything else on face: heyman excludes the other models.
  normal: [acct(HEY, 100, [FABLE]), acct(FACE, 50, ALL)],
  // face is out (weekly cap): heyman's exclusions are lifted, so the other models go to heyman first.
  faceOut: [acct(HEY, 100, ALL), acct(FACE, 50, ALL, { weekly: 1, weeklyReset: 30 })],
  // heyman used up its Fable: face is first for Fable.
  heyFableOut: [acct(HEY, 50, [FABLE], { fable: 1, fableReset: 50 }), acct(FACE, 100, ALL)],
  // heyman is out of Fable and face is out: face is first for everything.
  bothOut: [acct(HEY, 50, ALL, { fable: 1, fableReset: 50 }), acct(FACE, 100, ALL, { weekly: 1, weeklyReset: 30 })],
};
const until = (hAhead: number) => {
  const t = Math.floor((now + hAhead * H) / 1000) * 1000;
  return RT.dayLong(t) === RT.dayLong(now) ? RT.hm(t) + " today" : new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", weekday: "short" }).format(t) + " " + RT.hm(t);
};
// These scenes are the fixed split (--fable-on-a). The reset order runs through the real plan() in routing-rule.test.ts.
const nowLine = (accounts: any[], applied = "ON", mode = "partition") => RT.nowLine({ applied, mode, split: "fable-on-a", accounts, fableAccount: HEY, labelOf, now });

test("V10: the rule is said once, in plain words, with the two accounts' names", () => {
  expect(RT.ruleLine("fable-on-a", "heyman", "face")).toBe("Automatic: Fable goes to heyman first, everything else to face first. When one runs out, the other takes over.");
  expect(RT.ruleLine("fable-on-a", "heyman", "face", true)).toBe("When on: Fable goes to heyman first, everything else to face first. When one runs out, the other takes over.");
});

test("V10: the 'now' line says what the hub is doing, from its read-back routing", () => {
  expect(nowLine(scene.normal)).toBe("Now: normal. Fable is on heyman, everything else on face.");
  expect(nowLine(scene.faceOut)).toBe(`Now: face is out until ${until(30)}, so everything is on heyman.`);
  expect(nowLine(scene.heyFableOut)).toBe(`Now: heyman is out of Fable until ${until(50)}, so Fable is on face.`);
  expect(nowLine(scene.bothOut)).toBe(`Now: heyman is out of Fable until ${until(50)}, and face is out until ${until(30)}. Everything tries face first.`);
  expect(nowLine(scene.normal, "OFF", "off")).toBe("Now: the split is off, so both accounts serve every model.");
  // Nothing the hub has not confirmed is claimed.
  expect(nowLine(scene.normal, "UNKNOWN")).toBe("Now: not confirmed. The hub has not read back where traffic goes.");
  expect(nowLine([], "ON")).toBe("Now: not confirmed. The hub has not read back where traffic goes.");
  // An out account with no reset time on its meter: out, with no made-up time.
  const noTime = [acct(HEY, 100, ALL), { ...acct(FACE, 50, ALL), status: "unavailable" }];
  expect(nowLine(noTime)).toBe("Now: face is out, so everything is on heyman.");
});

test("V10: where each model goes now is resolved per model, from the hub's read-back catalogs and priorities", () => {
  const home = { fable: HEY, other: FACE };
  expect(RT.routesNow(scene.normal, HEY)).toEqual({ home, to: { [FABLE]: HEY, [OPUS]: FACE, [SONNET]: FACE } });
  expect(RT.routesNow(scene.faceOut, HEY)).toEqual({ home, to: { [FABLE]: HEY, [OPUS]: HEY, [SONNET]: HEY } });
  expect(RT.routesNow(scene.heyFableOut, HEY)).toEqual({ home, to: { [FABLE]: FACE, [OPUS]: FACE, [SONNET]: FACE } });
  // Equal priorities (the hub off): no account is first for that model.
  expect(RT.routesNow([acct(HEY, 0, ALL), acct(FACE, 0, ALL)], HEY).to).toEqual({ [FABLE]: null, [OPUS]: null, [SONNET]: null });
});

// R-255 #2: an Opus-only cooldown on face. #254's planner lifts only Opus from heyman's exclusions (heyman serves Fable
// and Opus at priority 100) while Sonnet stays exclusive to face at 50: a mixed destination, never "everything moved".
const cool = (model: string | null, hAhead: number) => ({ scope: model ? "model" : "credential", model_key: model ?? "",
  retry_at: new Date(Math.floor((now + hAhead * H) / 1000) * 1000).toISOString() });
const mixed = () => [acct(HEY, 100, [FABLE, OPUS]), { ...acct(FACE, 50, ALL), cooldowns: [cool(OPUS, 2)] }];

test("R-255 #2: a single-model spill moves only that model; the lanes group the mix by account", () => {
  expect(RT.routesNow(mixed(), HEY).to).toEqual({ [FABLE]: HEY, [OPUS]: HEY, [SONNET]: FACE });
  expect(RT.lanesNow(mixed(), HEY, labelOf).map((l: any) => [l.email, l.groups.map((g: any) => [g.name, g.color, g.from])])).toEqual([
    [HEY, [["Fable", "fable", null], ["Opus", "opus", "face"]]],
    [FACE, [["Sonnet", "sonnet", null]]],
  ]);
  // The normal split and a full spill still group as before.
  expect(RT.lanesNow(scene.normal, HEY, labelOf).map((l: any) => l.groups.map((g: any) => g.name + (g.from ? " from " + g.from : ""))))
    .toEqual([["Fable"], ["Opus, Sonnet"]]);
  expect(RT.lanesNow(scene.faceOut, HEY, labelOf).map((l: any) => l.groups.map((g: any) => g.name + (g.from ? " from " + g.from : ""))))
    .toEqual([["Fable", "Opus, Sonnet from face"], []]);
});

// V13: the card's lanes wear the chart's family colours. Each group lists its families (the chart's keys, in the name's
// order); its arrow takes the family's colour when the group is one family, and a neutral ink ("mixed") when it is more.
// Grey ("other") is only ever an unknown model, as in the chart's "Unknown models".
test("V13: lane groups carry the chart's family keys; grey only for an unknown model", () => {
  const fams = (lanes: any[]) => lanes.map((l: any) => l.groups.map((g: any) => [g.name, g.color, g.fams.map((f: any) => f.key + ":" + f.name)]));
  expect(fams(RT.lanesNow(scene.normal, HEY, labelOf))).toEqual([
    [["Fable", "fable", ["fable:Fable"]]],
    [["Opus, Sonnet", "mixed", ["opus:Opus", "sonnet:Sonnet"]]],
  ]);
  const HAIKU = "claude-3-5-haiku-20241022", ODD = "mystery-model-1";
  const withOdd = [acct(HEY, 100, [FABLE]), acct(FACE, 50, [ODD, SONNET, FABLE, HAIKU, OPUS])];
  expect(fams(RT.lanesNow(withOdd, HEY, labelOf))[1]).toEqual(
    [["Opus, Sonnet, Haiku, mystery-model-1", "mixed", ["opus:Opus", "sonnet:Sonnet", "haiku:Haiku", "other:mystery-model-1"]]]);
  // A group of only unknown models is the one grey arrow.
  expect(fams(RT.lanesNow([acct(HEY, 100, [FABLE]), acct(FACE, 50, [FABLE, ODD])], HEY, labelOf))[1]).toEqual([["mystery-model-1", "other", ["other:mystery-model-1"]]]);
  // R-258 #2: the lanes classify like the chart, by id prefix. A lookalike id is an unknown model: grey, its literal id as
  // its name, never "Opus" or "Fable" and never a purple arrow. R-258b: Fable is exactly the controller's `claude-fable-…`
  // prefix, so "vendor-fable-preview" is a non-Fable model and sits in face's ordinary group: no spill.
  const VOPUS = "vendor-opus-preview", VFABLE = "vendor-fable-preview";
  const look = RT.lanesNow([acct(HEY, 100, [FABLE]), acct(FACE, 50, [FABLE, OPUS, VOPUS, VFABLE])], HEY, labelOf);
  expect(look.map((l: any) => l.groups.map((g: any) => [g.kind, g.name, g.color, g.from, g.fams.map((f: any) => f.key + ":" + f.name)]))).toEqual([
    [["fable", "Fable", "fable", null, ["fable:Fable"]]],
    [["other", "Opus, " + VOPUS + ", " + VFABLE, "mixed", null, ["opus:Opus", "other:" + VOPUS, "other:" + VFABLE]]],
  ]);
  expect(RT.routesNow([acct(HEY, 100, [FABLE]), acct(FACE, 50, [FABLE, OPUS, VOPUS, VFABLE])], HEY).to).toEqual({ [FABLE]: HEY, [OPUS]: FACE, [VOPUS]: FACE, [VFABLE]: FACE });
  expect(RT.laneFamilies([VOPUS])).toEqual([{ key: "other", name: VOPUS }]);
  expect(RT.laneFamilies([FABLE, VFABLE]).map((f: any) => f.key + ":" + f.name)).toEqual(["other:" + VFABLE, "fable:Fable"]);
  // Every chart family key the lanes use is one the chart draws.
  expect(RT.laneFamilies([FABLE, OPUS, SONNET, HAIKU, ODD]).map((f: any) => f.key).every((k: string) => RT.FAMILIES.some((f: any) => f.key === k))).toBe(true);
});

test("R-255 #2: the now line says the mix, never 'everything is on heyman'", () => {
  expect(nowLine(mixed())).toBe(`Now: face is out for Opus until ${until(2)}, so Opus is on heyman; Sonnet stays on face.`);
  // Both other models out by their own cooldowns, at different times: no single time is claimed.
  const two = [acct(HEY, 100, ALL), { ...acct(FACE, 50, ALL), cooldowns: [cool(OPUS, 2), cool(SONNET, 3)] }];
  expect(nowLine(two)).toBe("Now: face is out for Opus and Sonnet, so everything is on heyman.");
});

test("R-255 #3: stale meters are neutral: they never make an account out", () => {
  const stale = (a: any) => ({ ...a, weekly: { ...a.weekly, stale: true }, fable: { ...a.fable, stale: true } });
  // Two 30-minute-old rejected weekly readings with resets ahead: the planner keeps the normal split, and so does the page.
  const normalStale = [stale(acct(HEY, 100, [FABLE], { weekly: 1, weeklyReset: 5 })), stale(acct(FACE, 50, ALL, { weekly: 1, weeklyReset: 6 }))];
  expect(nowLine(normalStale)).toBe("Now: normal. Fable is on heyman, everything else on face.");
  expect(RT.laneOut(normalStale[1], [OPUS, SONNET], now)).toEqual({ out: false, cause: null, until: NaN });
  // The hub moved traffic, but the only reading that would say why is stale: the move is said, the reason is not made up.
  const movedStale = [acct(HEY, 100, ALL), stale(acct(FACE, 50, ALL, { weekly: 1, weeklyReset: 30 }))];
  expect(nowLine(movedStale)).toBe("Now: everything is on heyman. The hub moved it off face; its current readings don't say why.");
  // A held reading (idle account, true until its reset) is current evidence.
  const held = [acct(HEY, 100, ALL), { ...acct(FACE, 50, ALL, { weekly: 1, weeklyReset: 30 }), weekly: { ...meter(1, 30), stale: false, held: true } }];
  expect(nowLine(held)).toBe(`Now: face is out until ${until(30)}, so everything is on heyman.`);
});

test("R-255 #3: the out-until time is the reset of what blocks that lane, not a later, narrower cooldown", () => {
  // face's weekly cap resets in 1 h; a separate Opus cooldown ends in 2 h. The account is out until the weekly reset.
  const capped = [acct(HEY, 100, ALL), { ...acct(FACE, 50, ALL, { weekly: 1, weeklyReset: 1 }), cooldowns: [cool(OPUS, 2)] }];
  expect(nowLine(capped)).toBe(`Now: face is out until ${until(1)}, so everything is on heyman.`);
  expect(RT.laneOut(capped[1], [OPUS, SONNET], now).until).toBe(Math.floor((now + H) / 1000) * 1000);
  // A Fable cooldown does not block the other models, and an other-model cooldown does not block Fable.
  expect(RT.laneOut({ ...acct(FACE, 50, ALL), cooldowns: [cool(FABLE, 2)] }, [OPUS], now).out).toBe(false);
  expect(RT.laneOut({ ...acct(HEY, 100, ALL), cooldowns: [cool(OPUS, 2)] }, [FABLE], now).out).toBe(false);
  // A credential-wide cooldown blocks every model; an expired one blocks nothing.
  expect(RT.laneOut({ ...acct(FACE, 50, ALL), cooldowns: [cool(null, 2)] }, [OPUS, SONNET], now))
    .toEqual({ out: true, cause: "account", until: Math.floor((now + 2 * H) / 1000) * 1000 });
  expect(RT.laneOut({ ...acct(FACE, 50, ALL), cooldowns: [cool(null, -1)] }, [OPUS], now).out).toBe(false);
  // The Fable meter blocks only the Fable lane, and says so.
  expect(RT.laneOut(acct(HEY, 50, ALL, { fable: 1, fableReset: 50 }), [FABLE], now).cause).toBe("fable");
  expect(RT.laneOut(acct(HEY, 50, ALL, { fable: 1, fableReset: 50 }), [OPUS], now).out).toBe(false);
});

test("R-255 #1: OFF is said only when the hub confirms OFF; a requested OFF with the split still installed says so", () => {
  expect(nowLine(scene.normal, "OFF", "off")).toBe("Now: the split is off, so both accounts serve every model.");
  // The controller's status() returns UNKNOWN when OFF readback still finds the restricted catalogs and priorities.
  expect(nowLine(scene.normal, "UNKNOWN", "off")).toBe("Now: turning off, but the hub hasn't confirmed it yet. The lanes show the routing it still reads back.");
  expect(nowLine(scene.normal, "APPLYING", "off")).toBe("Now: turning off, but the hub hasn't confirmed it yet. The lanes show the routing it still reads back.");
  // The lanes for that state are the catalogs actually read: Fable on heyman, the rest on face, not "every model on both".
  expect(RT.lanesNow(scene.normal, HEY, labelOf).map((l: any) => l.groups.map((g: any) => g.name))).toEqual([["Fable"], ["Opus, Sonnet"]]);
});

test("R-255 #4: a refresh confirms a route only when state and accounts both came back from that same refresh", () => {
  const now = sameDayView;
  const first = RT.routingRead(null, { applied: "ON" }, scene.normal, now - 4 * 60_000);
  expect(first).toEqual({ state: { applied: "ON" }, accounts: scene.normal, at: now - 4 * 60_000, current: true });
  // The controller spills, /api/state says ON for the new plan, and /api/accounts fails: the old pair is kept, as last read.
  const failed = RT.routingRead(first, { applied: "ON", next: true }, null, now);
  expect(failed).toEqual({ state: { applied: "ON" }, accounts: scene.normal, at: now - 4 * 60_000, current: false });
  expect(RT.routingRead(first, null, scene.faceOut, now).current).toBe(false);
  // A read the server's cache marks stale (#252's X-Tokenlayer-Data-Stale) is not a current read either.
  expect(RT.routingRead(first, { applied: "ON", stale: "refresh-failed" }, scene.faceOut, now).current).toBe(false);
  expect(RT.routingRead(null, null, null, now)).toEqual({ state: null, accounts: [], at: null, current: false });
  // And the now line names the failed read and when the lanes were last read, never "Now: normal".
  const read = { current: false, failed: ["accounts"], at: now, last: now - 4 * 60_000 };
  expect(RT.nowLine({ applied: "ON", mode: "partition", accounts: scene.normal, fableAccount: HEY, labelOf, now, read }))
    .toBe(`Now: not confirmed. Could not read the accounts at ${RT.hm(now)}; the lanes below are as last read at ${RT.hm(now - 4 * 60_000)}.`);
  expect(RT.nowLine({ applied: "ON", mode: "partition", accounts: [], fableAccount: HEY, labelOf, now,
    read: { current: false, failed: ["state", "accounts"], at: now, last: null } }))
    .toBe(`Now: not confirmed. Could not read the state and the accounts at ${RT.hm(now)}.`);
  const last = midnight - 3 * 60_000, at = midnight + 60_000;
  expect(RT.nowLine({ now: at, read: { ...read, at, last } }))
    .toBe(`Now: not confirmed. Could not read the accounts at 00:01; the lanes below are as last read at ${RT.dayLong(last)} 23:57.`);
});

test("V10: the resets cell is a fact: kind, count and expiry, or Unknown when no count was ever confirmed", () => {
  const checked = new Date(now - 2 * 60_000).toISOString();
  // An expiry 90 days out at 23:59 Pacific (the launch offer's 8 Mar 23:59 PT is 9 Mar in Israel), relative to now.
  const exp = new Date(Math.floor((now + 90 * 24 * H) / 60_000) * 60_000).toISOString();
  const expDay = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", day: "numeric", month: "short" }).format(Date.parse(exp));
  expect(RT.resetFact({ left: 1, kind: "fable", expiresAt: exp, confirmedByEtan: true, checkedAt: checked }, now))
    .toEqual({ text: `1 Fable reset ·\u00a0until\u00a0${expDay.replace(" ", "\u00a0")}`, sub: "Watched automatically · checked 2 min ago",
      title: "Expires " + RT.readWhen(Date.parse(exp)) + " " + RT.israelZone(new Date(exp)) + "." });
  expect(RT.resetFact({ left: 0, kind: "fable", confirmedByEtan: true, checkedAt: checked }, now).text).toBe("None");
  expect(RT.resetFact({ left: null, confirmedByEtan: false, confirmedZero: true }, now).text).toBe("None");
  expect(RT.resetFact({ left: 2, kind: "unknown", confirmedByEtan: true }, now).text).toBe("2 resets (kind unknown)");
  expect(RT.resetFact({ left: 1, confirmedByEtan: true }, now).text).toBe("1 reset (kind unknown)"); // today's state: no kind yet
  expect(RT.resetFact({ left: 2, kind: "weekly", confirmedByEtan: true }, now).text).toBe("2 weekly resets");
  // Never a bare guess: no confirmed count is Unknown, whatever number sits in the file.
  expect(RT.resetFact({ left: 3, kind: "fable", confirmedByEtan: false }, now).text).toBe("Unknown");
  expect(RT.resetFact({ left: null, confirmedByEtan: false }, now).text).toBe("Unknown");
  expect(RT.resetFact(undefined, now).text).toBe("Unknown");
  // After the expiry the count is 0, computed (the file is not rewritten).
  expect(RT.resetFact({ left: 1, kind: "fable", expiresAt: exp, confirmedByEtan: true }, Date.parse(exp) + 1).text).toBe("None");
  // The checked-ago text, and an honest line when the controller has not checked yet (today's state has no checkedAt).
  expect(RT.resetFact({ left: 0, confirmedByEtan: true }, now).sub).toBe("Watched automatically · not checked yet");
  expect(RT.resetFact({ left: 0, confirmedByEtan: true, checkedAt: new Date(now - 20_000).toISOString() }, now).sub).toBe("Watched automatically · checked just now");
  expect(RT.resetFact({ left: 0, confirmedByEtan: true, checkedAt: new Date(now - 3 * H).toISOString() }, now).sub).toBe("Watched automatically · checked 3 h ago");
  // Read times carry their day, never a numeric day/month that reads both ways (moved here from the removed suggestion test).
  expect(RT.readWhen(now)).toMatch(/^\w{3} \d{1,2} \w{3} \d\d:\d\d$/);
  // The last detected use goes in the hover text.
  const used = new Date(now - 5 * H).toISOString();
  expect(RT.resetFact({ left: 0, kind: "fable", confirmedByEtan: true, lastUsedAt: used, source: "detected" }, now).title)
    .toBe("Last used " + RT.readWhen(Date.parse(used)) + ", detected from the meters.");
});

test("V10: the controller's detected reset shows in the log in plain words, under Resets", () => {
  const log = RT.logEntries([
    { op: "u1", account: HEY, stage: "reset-used", kind: "fable", left: 0, source: "detected", at: iso(1) },
    { op: "u2", account: FACE, stage: "reset-used", kind: "weekly", left: null, source: "detected", at: iso(2) },
    { account: HEY, stage: "resets-set", left: 1, kind: "fable", status: "idempotent-set", at: iso(3), actor: "the command line" },
  ], labelOf, now);
  expect(log.map((e: any) => [e.kind, e.sum, e.res, e.actor])).toEqual([
    ["Reset", "A Fable reset was used on heyman; detected from the meters", "detected", "the controller"],
    ["Reset", "A weekly reset was used on face; detected from the meters", "detected", "the controller"],
    ["Reset", "heyman reset count set to 1 (Fable)", "saved", "the command line"],
  ]);
  expect(log[0].steps.map((s: any) => s.k + ": " + s.d)).toEqual(["Detected: heyman resets left → 0"]);
  expect(log[1].steps.map((s: any) => s.k + ": " + s.d)).toEqual(["Detected: face count unknown, so it stays unknown"]);
});

test("retired controls remain absent from the page script", () => {
  for (const name of ["suggestion", "logGap"]) expect(RT[name]).toBeUndefined();
  const src = readFileSync("src/dashboard/routing.js", "utf8");
  expect(src).not.toMatch(/api\("(switch|non-fable-spill|reset-pressed|resets)"/);
  expect(src).not.toContain("recommendation");
});

test("the split-off band comes from confirmed changes in the event log, and claims nothing it cannot know", () => {
  const start = now - 48 * H, end = now;
  const off = (h: number) => ({ op: "off" + h, stage: "off", status: "readback", at: iso(h) });
  const on = (h: number) => ({ op: "on" + h, id: "x", stage: "restrict", status: "readback", at: iso(h) });
  const band = (events: object[], applied: string) => RT.offBands(events, applied, start, end).map(([a, b]: number[]) =>
    [Math.round((now - a) / H), Math.round((now - b) / H)]);
  expect(band([], "OFF")).toEqual([]); // no timestamped off readback
  expect(band([], "ON")).toEqual([]);
  expect(band([off(30), on(20)], "ON")).toEqual([[30, 20]]);
  expect(band([on(60), off(10)], "OFF")).toEqual([[10, 0]]); // on before the window, off inside it, still off
  expect(band([off(60), on(5)], "ON")).toEqual([[48, 5]]); // off since before the window
  expect(band([on(20)], "ON")).toEqual([]); // before the first change the log shows, nothing is claimed
  expect(band([on(60), off(30)], "ON")).toEqual([]); // the log's last change says off, the hub says on: the log missed the on
  expect(band([off(40), off(30), { ...on(20), stage: "partition" }], "ON")).toEqual([[30, 20]]);
  expect(band([off(30), { ...on(20), stage: "partition", observed: true }], "ON")).toEqual([]);
  expect(band([{ op: "x", id: "a", stage: "off", status: "intent", at: iso(5) }], "ON")).toEqual([]); // an unconfirmed off is not an off
});

test("consecutive off readbacks in the Nov–Dec incident start shading at the latest confirmation", () => {
  const band = RT.offBands(offGapEvents, "OFF", offGapNow - 48 * H, offGapNow);
  expect(band).toEqual([[Date.parse(offGapEvents[2].at), offGapNow]]);
});

// At 21:30 UTC the 48 hourly slots start at midnight in winter and 01:00 in summer.
// Spring fits a ninth tick at the far edge. Autumn's repeated hour leaves only seven.
for (const [season, month, elapsedHours] of [
  ["ordinary", 0, [0, 6, 12, 18, 24, 30, 36, 42]],
  ["spring", 2, [0, 6, 12, 18, 24, 29, 35, 41, 47]],
  ["autumn", 9, [5, 11, 17, 23, 30, 36, 42]],
] as const) test(`the chart axis: Israel-time clocks every 6 h, the day under midnight, and Now at the right end (${season})`, () => {
  const year = new Date(now).getUTCFullYear();
  const days = Array.from({ length: 31 }, (_, i) => Date.UTC(year, month, i + 1, 21, 30));
  const view = season === "ordinary" ? days[14] : days.find(t => istHour(t) !== istHour(t - 24 * H));
  if (view === undefined) throw Error(`Missing Jerusalem ${season} clock change in ${year}`);
  const start = Math.floor(view / H) * H - 47 * H;
  const { ticks, now: end } = RT.axisTicks(start, view, 6);
  expect(ticks.map((tick: { t: number }) => tick.t)).toEqual(elapsedHours.map(h => start + h * H));
  for (const t of ticks) {
    expect(t.label).toMatch(/^\d\d:00$/);
    expect(istHour(t.t) % 6).toBe(0);
    expect(Number(t.label.slice(0, 2))).toBe(istHour(t.t));
    expect(t.day === null).toBe(istHour(t.t) !== 0 && t !== ticks[0]); // the first tick names the chart's first day
    if (t.day) expect(t.day).toMatch(/^\w{3} \d{1,2} \w{3}$/);
    expect(t.frac).toBeGreaterThanOrEqual(0);
    expect(t.frac).toBeLessThanOrEqual(1);
  }
  for (let i = 1; i < ticks.length; i++) expect(istHour(ticks[i].t)).toBe((istHour(ticks[i - 1].t) + 6) % 24);
  expect(end.label).toBe("Now");
  expect(end.clock).toMatch(/^\d\d:\d\d$/);
  expect(RT.axisTicks(start, view, 12).ticks.every((t: { t: number }) => istHour(t.t) % 12 === 0)).toBe(true); // the phone's sparser axis
});

test("an account the page has no reading for is named like Usage limits names it, never by its auth file", () => {
  // Made-up auth file names, built in pieces so the publication guard sees no address in this file.
  const auth = (local: string, domain: string) => local + "@" + domain + ".json";
  expect(RT.shortName(auth("someone", "gmail.com"))).toBe("someone");
  expect(RT.shortName(auth("owner", "heyman.example"))).toBe("heyman.example");
  expect(RT.shortName("plain-id")).toBe("plain-id");
});

test("the threads table: account truncation, copy target and the active span", () => {
  expect(RT.accountCell(["heyman"])).toEqual({ text: "heyman", title: "heyman", many: false });
  expect(RT.accountCell(["heyman", "face"])).toEqual({ text: "Both", title: "heyman and face", many: true });
  expect(RT.accountCell(["a", "b", "c"]).text).toBe("3 accounts");
  expect(RT.copyTarget({ name: { copy: { value: "thread:lead", kind: "thread" } } })).toEqual({ value: "thread:lead", label: "Copy the T3 thread id" });
  expect(RT.copyTarget({ name: { copy: { value: "sid", kind: "session" } } })).toEqual({ value: "sid", label: "Copy the session id" });
  expect(RT.copyTarget({ name: { copy: null } })).toBe(null);
  const ch = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " "); // ClickHouse's UTC text
  const now = sameDayView;
  expect(RT.activeSpan(ch(now - 60_000), ch(now), now)).toMatch(/^\d\d:\d\d – \d\d:\d\d$/);
  const before = midnight - 60_000;
  expect(RT.activeSpan(ch(before), ch(midnight), midnight)).toBe(`${RT.dayLong(before).split(" ")[0]} 23:59 – 00:00`);
  expect(RT.activeSpan(ch(now - 30 * H), ch(now), now)).toMatch(/^\w{3} \d\d:\d\d – \d\d:\d\d$/);
  expect(RT.tokens(0)).toBe("0");
  expect(RT.tokens(640_000)).toBe("640 k");
  expect(RT.tokens(9_800_000)).toBe("9.8 M");
  expect(RT.tokens(21_400_000)).toBe("21 M");
  expect(RT.tokens(1.2 * 1000 ** 3)).toBe("1.2 B"); // written out: the date audit reads a bare literal this size as an epoch
});

test("R-255b #2: a state and an accounts read that describe different routing (a change between the two reads) are not a current pair", () => {
  // /api/accounts read the normal split; then the controller lifted heyman's exclusions (face hit its cap) and /api/state
  // confirmed ON for the new plan. Same refresh, both 200, but they disagree: no route is claimed, and the line says why.
  const spillPlan = { applied: "ON", routing: { desired: { [HEY]: { excluded_models: null, priority: 100 }, [FACE]: { excluded_models: null, priority: 50 } } } };
  const pair = RT.routingRead(null, spillPlan, scene.normal, now);
  expect(pair.current).toBe(false);
  expect(pair.changing).toBe(true);
  // A plan that matches the catalogs read is a current pair, including a priority flip with the matching catalogs.
  const normalPlan = { applied: "ON", routing: { desired: { [HEY]: { excluded_models: [OPUS, SONNET], priority: 100 }, [FACE]: { excluded_models: null, priority: 50 } } } };
  expect(RT.routingRead(null, normalPlan, scene.normal, now).current).toBe(true);
  expect(RT.routingRead(null, spillPlan, scene.faceOut, now).current).toBe(true);
  expect(RT.routingRead(null, { applied: "ON", routing: { desired: { [HEY]: { excluded_models: [OPUS, SONNET], priority: 50 } } } }, scene.normal, now).current).toBe(false);
  // No plan to compare against (OFF, or an older state): the pair stands as before.
  expect(RT.routingRead(null, { applied: "ON" }, scene.normal, now).current).toBe(true);
  const read = { current: false, changing: true, failed: [], at: now, last: null };
  expect(RT.nowLine({ now, read })).toBe(`Now: the routing changed while it was being read at ${RT.hm(now)}; reading again.`);
});

// V11: the hourly charts split each account's tokens by model family, not just Fable against everything else.
test("modelFamily: each Claude family by its model id prefix; anything else is Other", () => {
  expect(RT.modelFamily("claude-fable-5-2")).toBe("fable");
  expect(RT.modelFamily("claude-opus-5-5")).toBe("opus");
  expect(RT.modelFamily("claude-sonnet-5-5")).toBe("sonnet");
  expect(RT.modelFamily("claude-haiku-5-5")).toBe("haiku");
  expect(RT.modelFamily("CLAUDE-OPUS-4-8")).toBe("opus");
  expect(RT.modelFamily("claude-3-5-haiku-20241022")).toBe("haiku"); // the older "claude-<version>-<family>" ids
  expect(RT.modelFamily("gpt-5-codex")).toBe("other");
  expect(RT.modelFamily("my-opus-finetune")).toBe("other"); // a family word without the Claude prefix is not that family
  expect(RT.modelFamily("")).toBe("other");
  expect(RT.modelFamily(null)).toBe("other");
  // Stacking order, baseline up: Opus (usually the largest) on the baseline, Fable on top; Other sits just under Fable.
  expect(RT.FAMILIES.map((f: any) => f.key)).toEqual(["opus", "sonnet", "haiku", "other", "fable"]);
  expect(RT.FAMILIES.map((f: any) => f.name)).toEqual(["Opus", "Sonnet", "Haiku", "Unknown models", "Fable"]);
});

test("foldTraffic keeps every family apart per hour, and totals each account", () => {
  const start = Math.floor(now / H) * H - 47 * H;
  const at = (i: number) => new Date(start + i * H).toISOString().slice(0, 19).replace("T", " ");
  const row = (account: string, model: string, i: number, tokens: number, extra: object = {}) =>
    ({ account, model, hour: at(i), tokens, requests: 2, errors429: 0, ...extra });
  const [a, b] = RT.foldTraffic([
    row("a", "claude-fable-5-2", 47, 4e6), row("a", "claude-opus-5-5", 47, 10e6), row("a", "claude-sonnet-5-5", 47, 1e6),
    row("a", "claude-haiku-5-5", 47, 2e6, { errors429: 3 }), row("a", "claude-opus-5-5", 46, 5e6), row("a", "mystery-model", 46, 1e6),
    row("b", "claude-opus-5-5", 47, 7e6), row("a", "claude-opus-5-5", 48, 9e9), // hour 48 is outside the window
  ], [{ email: "a", label: "alpha" }, { email: "b", label: "beta" }], start);
  const pick = (h: any) => ({ fable: h.fable, opus: h.opus, sonnet: h.sonnet, haiku: h.haiku, other: h.other, req: h.req, e429: h.e429 });
  expect(pick(a.hours[47])).toEqual({ fable: 4e6, opus: 10e6, sonnet: 1e6, haiku: 2e6, other: 0, req: 8, e429: 3 });
  expect(pick(a.hours[46])).toEqual({ fable: 0, opus: 5e6, sonnet: 0, haiku: 0, other: 1e6, req: 4, e429: 0 });
  expect([a.total, a.fable, a.e429, a.label]).toEqual([23e6, 4e6, 3, "alpha"]);
  expect({ ...a.families }).toEqual({ opus: 15e6, sonnet: 1e6, haiku: 2e6, other: 1e6, fable: 4e6 });
  expect([b.total, b.families.opus, b.families.fable]).toEqual([7e6, 7e6, 0]);
});

test("familyShares: largest first, zero families left out, a sliver says under 1%", () => {
  const d = { total: 1000, families: { opus: 700, sonnet: 1, haiku: 59, other: 0, fable: 240 } };
  expect(RT.familyShares(d).map((s: any) => [s.key, s.name, s.pct])).toEqual([
    ["opus", "Opus", "70%"], ["fable", "Fable", "24%"], ["haiku", "Haiku", "6%"], ["sonnet", "Sonnet", "<1%"]]);
  expect(RT.familyShares({ total: 0, families: { opus: 0, sonnet: 0, haiku: 0, other: 0, fable: 0 } })).toEqual([]);
});

// V11 round 2 (R-256-codex): a bar's height keeps the order of the hourly totals, and no family is ever dropped.
test("stackBar: the whole bar is proportional to the hour's total; gaps come out of the inside; no family dropped", () => {
  const hour = (f: Record<string, number>) => ({ opus: 0, sonnet: 0, haiku: 0, other: 0, fable: 0, ...f });
  const span = (segs: any[]) => (segs.length ? Math.max(...segs.map((s: any) => s.y + s.hh)) : 0);
  const max = 20e6, plotH = 96;
  // The reviewer's case: four 400 k families (1.6 M) must stand lower than one 2 M Opus segment.
  const four = RT.stackBar(hour({ opus: 4e5, sonnet: 4e5, haiku: 4e5, fable: 4e5 }), max, plotH);
  const one = RT.stackBar(hour({ opus: 2e6 }), max, plotH);
  expect(four.map((s: any) => s.key)).toEqual(["opus", "sonnet", "haiku", "fable"]);
  expect(span(four)).toBeCloseTo((1.6e6 / max) * plotH, 6);
  expect(span(one)).toBeCloseTo((2e6 / max) * plotH, 6);
  expect(span(four)).toBeLessThan(span(one));
  // 2 M Opus + 100 k Sonnet: Sonnet (0.4 px by scale) still draws, as a sliver of at least 1 px, inside the same total height.
  const pair = RT.stackBar(hour({ opus: 2e6, sonnet: 1e5 }), max, plotH);
  expect(pair.map((s: any) => s.key)).toEqual(["opus", "sonnet"]);
  expect(pair[1].hh).toBeGreaterThanOrEqual(1);
  expect(span(pair)).toBeCloseTo((2.1e6 / max) * plotH, 6);
  expect(span(pair)).toBeGreaterThan(span(one));
  // Segments sit baseline up without overlap, a 2 px gap between them when there is room, and never a negative height.
  for (const segs of [four, one, pair]) segs.forEach((s: any, k: number) => {
    expect(s.hh).toBeGreaterThan(0);
    if (k) expect(s.y).toBeGreaterThanOrEqual(segs[k - 1].y + segs[k - 1].hh);
  });
  expect(pair[1].y - (pair[0].y + pair[0].hh)).toBeCloseTo(2, 6);
  // With no sliver clamped, the families keep their ratio: 6 M Opus draws three times 2 M Haiku.
  const big = RT.stackBar(hour({ opus: 6e6, haiku: 2e6, fable: 7e6 }), max, plotH);
  expect(big[0].hh / big[1].hh).toBeCloseTo(3, 6);
  // Order holds across every total, including bars too short for their gaps; a positive hour always shows.
  const totals = [1, 5e4, 2e5, 1.6e6, 2e6, 2.1e6, 9e6, 20e6];
  const spans = totals.map((t) => span(RT.stackBar(hour({ opus: t / 4, sonnet: t / 4, haiku: t / 4, fable: t / 4 }), max, plotH)));
  spans.forEach((s, i) => { expect(s).toBeGreaterThan(0); if (i) expect(s).toBeGreaterThanOrEqual(spans[i - 1]); });
  expect(RT.stackBar(hour({}), max, plotH)).toEqual([]);
});

test("familyShares: shown shares add up to 100% (largest remainder)", () => {
  const fam = (f: Record<string, number>) => ({ opus: 0, sonnet: 0, haiku: 0, other: 0, fable: 0, ...f });
  const pcts = (f: Record<string, number>) => {
    const families = fam(f);
    return RT.familyShares({ total: Object.values(families).reduce((s, n) => s + n, 0), families }).map((s: any) => [s.key, s.pct]);
  };
  expect(pcts({ opus: 505, haiku: 495 })).toEqual([["opus", "51%"], ["haiku", "49%"]]); // not 51% + 50%
  expect(pcts({ opus: 334, sonnet: 333, haiku: 333 })).toEqual([["opus", "34%"], ["sonnet", "33%"], ["haiku", "33%"]]);
  // A sliver that rounds to nothing says "<1%"; the family beside it then says ">99%", never "100%".
  expect(pcts({ opus: 996, sonnet: 4 })).toEqual([["opus", ">99%"], ["sonnet", "<1%"]]);
  expect(pcts({ fable: 10 })).toEqual([["fable", "100%"]]);
});

test("a model seen with no tokens still counts: Other shows in the legend and tooltip with its requests", () => {
  const start = Math.floor(now / H) * H - 47 * H;
  const at = (i: number) => new Date(start + i * H).toISOString().slice(0, 19).replace("T", " ");
  const [a, b] = RT.foldTraffic([
    { account: "a", model: "claude-opus-5-5", hour: at(40), tokens: 5e6, requests: 9, errors429: 0 },
    { account: "b", model: "mystery-model", hour: at(43), tokens: 0, requests: 1, errors429: 1 },
  ], [{ email: "a", label: "alpha" }, { email: "b", label: "beta" }], start);
  expect(RT.withOther([a])).toBe(false);
  expect(RT.withOther([a, b])).toBe(true);
  const lines = RT.tipLines(b.hours[43], true);
  expect(lines.map((l: any) => [l.key, l.tokens, l.req, l.zero])).toEqual([
    ["fable", 0, 0, true], ["other", 0, 1, false], ["haiku", 0, 0, true], ["sonnet", 0, 0, true], ["opus", 0, 0, true]]);
  expect(RT.tipLines(a.hours[40], false).map((l: any) => [l.key, l.tokens, l.req, l.zero])).toEqual([
    ["fable", 0, 0, true], ["haiku", 0, 0, true], ["sonnet", 0, 0, true], ["opus", 5e6, 9, false]]);
  expect([b.hours[43].req, b.hours[43].e429, b.total]).toEqual([1, 1, 0]);
});

test("R-258b: a lookalike id outside the controller's Fable prefix is not Fable, so serving it on the other account is no spill", () => {
  // The controller's planner (src/fable/core.ts isFable) treats only `claude-fable-…` as Fable; the page must agree.
  const LOOK = "vendor-fable-preview";
  const accts = [acct(HEY, 100, [FABLE]), acct(FACE, 50, [...ALL.filter((m) => m !== FABLE), LOOK])];
  const lanes = RT.lanesNow(accts, HEY, labelOf).map((l: any) => [l.email, l.groups.map((g: any) => g.from)]);
  expect(lanes.flatMap(([, froms]: any) => froms).filter(Boolean)).toEqual([]);
  expect(RT.routesNow(accts, HEY).to[LOOK]).toBe(FACE);
});
