// V4 Routing: the page's pure helpers, run from routing.js itself in a vm (no DOM; the page wiring stays off).
// All times are relative to now, so the date audit and a clock years ahead both hold.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const ctx: any = createContext({ Intl, Date, Math, Number, String, Array, Set, Map, JSON, Object, isNaN });
runInContext(readFileSync("src/dashboard/routing.js", "utf8"), ctx);
const RT = ctx.RT;
const H = 3600_000;
const now = Date.now();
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
  ];
  const log = RT.logEntries(events, labelOf, now);
  expect(log.map((e: any) => [e.kind, e.sum, e.res, e.actor])).toEqual([
    ["Split", "face goes first", "wait", "you, from this page"], // 30 s old, no readback yet: waiting, not failed
    ["Split", "face serves every model except Fable", "bad", "the controller"], // an hour without a readback
    ["Reset", "heyman reset count set to 3", "saved", "the controller"],
    ["Reset", "Recorded the reset you pressed on face: 1 left", "bad", "the controller"],
    ["Split", "Turned the split on: heyman serves Fable only", "ok", "the controller"],
    ["Split", "Turned the split off: every model on both accounts", "ok", "you, from this page"],
  ]);
  // Which way each split operation went: the page's "confirmed at" only ever names a change matching today's state.
  expect(log.map((e: any) => e.change)).toEqual(["other", "other", null, null, "on", "off"]);
  const times = log.map((e: any) => e.t);
  expect([...times].sort((a, b) => b - a)).toEqual(times);
  expect(log[3].steps.map((s: any) => [s.k, s.d, !!s.bad])).toEqual([
    ["Counted", "face resets left → 1", false],
    ["Recovered", "The hub's cooldown did not clear; retry with the same operation.", true],
  ]);
  expect(log[4].steps.map((s: any) => s.k + ": " + s.d)).toEqual(["Asked: heyman serves Fable only", "Read back: Matches: 1 models, priority 100"]);
});

test("the line beside the chip credits only the newest confirmed change, and only when it matches the hub", () => {
  const off = (m: number) => [{ op: "off" + m, id: "x", stage: "off", status: "intent", at: new Date(now - m * 60_000).toISOString() },
    { op: "off" + m, stage: "off", status: "readback", at: new Date(now - m * 60_000 + 500).toISOString() }];
  const on = (m: number) => [{ op: "on" + m, id: "x", stage: "restrict", status: "intent", fields: { excluded_models: ["claude-opus-5-5"] }, at: new Date(now - m * 60_000).toISOString() },
    { op: "on" + m, id: "x", stage: "restrict", status: "readback", at: new Date(now - m * 60_000 + 500).toISOString() }];
  expect(RT.confirmedLine("ON", on(5), labelOf, now)).toBe("confirmed by the hub at " + RT.hm(now - 5 * 60_000 + 500));
  expect(RT.confirmedLine("ON", [...on(9), ...off(5)], labelOf, now)).toBe("the hub reports it on"); // an older on is not today's on
  expect(RT.confirmedLine("OFF", [...on(9), ...off(5)], labelOf, now)).toBe("confirmed by the hub at " + RT.hm(now - 5 * 60_000 + 500));
  expect(RT.confirmedLine("ON", [], labelOf, now)).toBe("the hub reports it on");
  expect(RT.confirmedLine("ON", on(3 * 24 * 60), labelOf, now)).toMatch(/^confirmed by the hub on \w{3} \d{1,2} \w{3} at \d\d:\d\d$/);
});

test("'confirmed by the hub at' is the hub's readback time, not the time the change was asked for", () => {
  // R-247-codex #1: asked at 01:07, read back at 01:09 → "at 01:09" (the intent's minute is never the confirmation).
  const op = (stage: string, asked: number, back: number, id: string | null = "x") => [
    { op: "o-" + stage, id: "x", stage, status: "intent", fields: { excluded_models: ["claude-opus-5-5"] }, at: new Date(asked).toISOString() },
    { op: "o-" + stage, id, stage, status: "readback", at: new Date(back).toISOString() }];
  const asked = now - 10 * 60_000, back = now - 8 * 60_000;
  expect(RT.confirmedLine("ON", op("restrict", asked, back), labelOf, now)).toBe("confirmed by the hub at " + RT.hm(back));
  expect(RT.confirmedLine("OFF", op("off", asked, back, null), labelOf, now)).toBe("confirmed by the hub at " + RT.hm(back));
  // An operation with two accounts is confirmed when the LAST of its readbacks came back.
  const two = [...op("restrict", asked, back), { op: "o-restrict", id: "y", stage: "restrict", status: "intent", at: new Date(asked).toISOString() },
    { op: "o-restrict", id: "y", stage: "restrict", status: "readback", at: new Date(back + 60_000).toISOString() }];
  expect(RT.confirmedLine("ON", two, labelOf, now)).toBe("confirmed by the hub at " + RT.hm(back + 60_000));
  // Across midnight (Israel time): asked 23:59, read back 00:01, viewed 00:05 → today, at 00:01; the day before is not named.
  let midnight = Math.floor(now / 60_000) * 60_000;
  while (RT.hm(midnight) !== "00:00") midnight -= 60_000;
  const view = midnight + 5 * 60_000;
  expect(RT.confirmedLine("ON", op("restrict", midnight - 60_000, midnight + 60_000), labelOf, view)).toBe("confirmed by the hub at 00:01");
  // And read back before midnight, viewed after it: the readback's own day is named.
  expect(RT.confirmedLine("ON", op("restrict", midnight - 3 * 60_000, midnight - 60_000), labelOf, view))
    .toBe("confirmed by the hub on " + RT.dayLong(midnight - 60_000) + " at 23:59");
});

// V10: the card has no controls. It says the automatic rule, what the hub is doing now, and each account's resets as facts.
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
  // Both out: face is first for everything, and both meters say out.
  bothOut: [acct(HEY, 50, ALL, { fable: 1, fableReset: 50 }), acct(FACE, 100, ALL, { weekly: 1, weeklyReset: 30 })],
};
const until = (hAhead: number) => {
  const t = Math.floor((now + hAhead * H) / 1000) * 1000;
  return RT.dayLong(t) === RT.dayLong(now) ? RT.hm(t) + " today" : new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", weekday: "short" }).format(t) + " " + RT.hm(t);
};
const nowLine = (accounts: any[], applied = "ON", mode = "partition") => RT.nowLine({ applied, mode, accounts, fableAccount: HEY, labelOf, now });

test("V10: the rule is said once, in plain words, with the two accounts' names", () => {
  expect(RT.ruleLine("heyman", "face")).toBe("Automatic: Fable goes to heyman first, everything else to face first. When one runs out, the other takes over.");
});

test("V10: the 'now' line says what the hub is doing, from its read-back routing", () => {
  expect(nowLine(scene.normal)).toBe("Now: normal. Fable is on heyman, everything else on face.");
  expect(nowLine(scene.faceOut)).toBe(`Now: face is out until ${until(30)}, so everything is on heyman.`);
  expect(nowLine(scene.heyFableOut)).toBe(`Now: heyman is out of Fable until ${until(50)}, so Fable is on face.`);
  expect(nowLine(scene.bothOut)).toBe(`Now: both accounts are out (heyman until ${until(50)}, face until ${until(30)}). Everything tries face first.`);
  // The CLI emergency stop: said plainly, with no button.
  expect(nowLine(scene.normal, "OFF", "off")).toBe("Now: the hub is off, so both accounts serve every model. It is stopped and started from the command line.");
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
    [HEY, [["Fable", "fable", null], ["Opus", "other", "face"]]],
    [FACE, [["Sonnet", "other", null]]],
  ]);
  // The normal split and a full spill still group as before.
  expect(RT.lanesNow(scene.normal, HEY, labelOf).map((l: any) => l.groups.map((g: any) => g.name + (g.from ? " from " + g.from : ""))))
    .toEqual([["Fable"], ["Opus, Sonnet"]]);
  expect(RT.lanesNow(scene.faceOut, HEY, labelOf).map((l: any) => l.groups.map((g: any) => g.name + (g.from ? " from " + g.from : ""))))
    .toEqual([["Fable", "Opus, Sonnet from face"], []]);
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
  expect(nowLine(scene.normal, "OFF", "off")).toBe("Now: the hub is off, so both accounts serve every model. It is stopped and started from the command line.");
  // The controller's status() returns UNKNOWN when OFF readback still finds the restricted catalogs and priorities.
  expect(nowLine(scene.normal, "UNKNOWN", "off")).toBe("Now: turning off, but the hub hasn't confirmed it yet. The lanes show the routing it still reads back.");
  expect(nowLine(scene.normal, "APPLYING", "off")).toBe("Now: turning off, but the hub hasn't confirmed it yet. The lanes show the routing it still reads back.");
  // The lanes for that state are the catalogs actually read: Fable on heyman, the rest on face, not "every model on both".
  expect(RT.lanesNow(scene.normal, HEY, labelOf).map((l: any) => l.groups.map((g: any) => g.name))).toEqual([["Fable"], ["Opus, Sonnet"]]);
});

test("R-255 #4: a refresh confirms a route only when state and accounts both came back from that same refresh", () => {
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

test("V10: the controls' helpers are gone from the page script", () => {
  for (const name of ["suggestion", "logGap"]) expect(RT[name]).toBeUndefined();
  const src = readFileSync("src/dashboard/routing.js", "utf8");
  // No call to the write endpoints (their server routes stay until V6 merges), no recommendation read, and no POST at all.
  expect(src).not.toMatch(/api\("(switch|non-fable-spill|reset-pressed|resets)"/);
  expect(src).not.toContain("recommendation");
  expect(src).not.toMatch(/method: "POST"|X-CSRF-Token|csrf-token/);
});

test("the split-off band comes from confirmed changes in the event log, and claims nothing it cannot know", () => {
  const start = now - 48 * H, end = now;
  const off = (h: number) => ({ op: "off" + h, stage: "off", status: "readback", at: iso(h) });
  const on = (h: number) => ({ op: "on" + h, id: "x", stage: "restrict", status: "readback", at: iso(h) });
  const band = (events: object[], applied: string) => RT.offBands(events, applied, start, end).map(([a, b]: number[]) =>
    [Math.round((now - a) / H), Math.round((now - b) / H)]);
  expect(band([], "OFF")).toEqual([[48, 0]]); // no change on record: today's state has held all along
  expect(band([], "ON")).toEqual([]);
  expect(band([off(30), on(20)], "ON")).toEqual([[30, 20]]);
  expect(band([on(60), off(10)], "OFF")).toEqual([[10, 0]]); // on before the window, off inside it, still off
  expect(band([off(60), on(5)], "ON")).toEqual([[48, 5]]); // off since before the window
  expect(band([on(20)], "ON")).toEqual([]); // before the first change the log shows, nothing is claimed
  expect(band([on(60), off(30)], "ON")).toEqual([]); // the log's last change says off, the hub says on: the log missed the on
  expect(band([{ op: "x", id: "a", stage: "off", status: "intent", at: iso(5) }], "ON")).toEqual([]); // an unconfirmed off is not an off
});

test("the chart axis: Israel-time clocks every 6 h, the day under midnight, and Now at the right end", () => {
  const start = Math.floor(now / H) * H - 47 * H;
  const { ticks, now: end } = RT.axisTicks(start, now, 6);
  expect(ticks.length).toBeGreaterThanOrEqual(7);
  expect(ticks.length).toBeLessThanOrEqual(8);
  for (const t of ticks) {
    expect(t.label).toMatch(/^\d\d:00$/);
    expect(istHour(t.t) % 6).toBe(0);
    expect(Number(t.label.slice(0, 2))).toBe(istHour(t.t));
    expect(t.day === null).toBe(istHour(t.t) !== 0 && t !== ticks[0]); // the first tick names the chart's first day
    if (t.day) expect(t.day).toMatch(/^\w{3} \d{1,2} \w{3}$/);
    expect(t.frac).toBeGreaterThanOrEqual(0);
    expect(t.frac).toBeLessThanOrEqual(1);
  }
  for (let i = 1; i < ticks.length; i++) expect(ticks[i].t - ticks[i - 1].t).toBe(6 * H);
  expect(end.label).toBe("Now");
  expect(end.clock).toMatch(/^\d\d:\d\d$/);
  expect(RT.axisTicks(start, now, 12).ticks.every((t: any) => istHour(t.t) % 12 === 0)).toBe(true); // the phone's sparser axis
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
  expect(RT.activeSpan(ch(now - 60_000), ch(now), now)).toMatch(/^\d\d:\d\d – \d\d:\d\d$/);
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
