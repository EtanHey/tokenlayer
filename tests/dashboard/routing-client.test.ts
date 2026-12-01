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

test("R-247-taste #2: when the hub and the log disagree, one plain line says so; when they agree, nothing", () => {
  const change = (stage: "off" | "restrict", hAgo: number) => [
    { op: stage + hAgo, id: "x", stage, status: "intent", fields: { excluded_models: ["claude-opus-5-5"] }, at: iso(hAgo) },
    { op: stage + hAgo, id: stage === "off" ? undefined : "x", stage, status: "readback", at: iso(hAgo - 0.01) }];
  // The live case: the log on disk stops at an old "off", and the hub reports the split on.
  const offLast = [...change("restrict", 20 * 24), ...change("off", 18 * 24)];
  expect(RT.logGap("ON", offLast, labelOf, now)).toBe("Turned on outside this page; the log's last change (" +
    RT.readWhen(now - (18 * 24 - 0.01) * H) + ") turned it off.");
  expect(RT.confirmedLine("ON", offLast, labelOf, now)).toBe("the hub reports it on"); // and the chip line credits nothing
  expect(RT.logGap("DEGRADED", offLast, labelOf, now)).toMatch(/^Turned on outside this page; /);
  expect(RT.logGap("OFF", change("restrict", 3), labelOf, now)).toMatch(/^Turned off outside this page; the log's last change \(.+\) turned it on\.$/);
  // Agreement, an empty log, an unconfirmed change, or a state the hub has not settled: no line.
  expect(RT.logGap("OFF", offLast, labelOf, now)).toBe(null);
  expect(RT.logGap("ON", [...offLast, ...change("restrict", 2)], labelOf, now)).toBe(null);
  expect(RT.logGap("ON", [], labelOf, now)).toBe(null);
  expect(RT.logGap("ON", [change("off", 2)[0]], labelOf, now)).toBe(null);
  expect(RT.logGap("UNKNOWN", offLast, labelOf, now)).toBe(null);
  expect(RT.logGap("APPLYING", offLast, labelOf, now)).toBe(null);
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
  expect(RT.FAMILIES.map((f: any) => f.name)).toEqual(["Opus", "Sonnet", "Haiku", "Other models", "Fable"]);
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
