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

test("V10: where each model group goes now, per account; a spill moves the group to the other account's row", () => {
  expect(RT.routesNow(scene.normal, HEY)).toEqual({ fable: HEY, other: FACE, home: { fable: HEY, other: FACE } });
  expect(RT.routesNow(scene.faceOut, HEY)).toEqual({ fable: HEY, other: HEY, home: { fable: HEY, other: FACE } });
  expect(RT.routesNow(scene.heyFableOut, HEY)).toEqual({ fable: FACE, other: FACE, home: { fable: HEY, other: FACE } });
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
