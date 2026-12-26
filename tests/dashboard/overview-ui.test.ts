import { overviewSource } from "../../src/dashboard/overview-source";
// W1: the page's own arithmetic (src/dashboard/overview.js), run in a vm with no DOM: the Claude pool, reset steps,
// projections, runway, drain and the stale words on the other labs.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite, Promise, Error, setTimeout, clearTimeout });
runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), context);
const TL = context.TL;
const H = 3_600_000, D = 24 * H;
const now = Math.floor(Date.now() / H) * H; // on the hour, so the spans below are whole
const iso = (t: number) => new Date(t).toISOString();

function account(label: string, credential: string, used: number, resetIn: number, role = "other") {
  const m = { state: "fresh", pct: used, status: "allowed", reset_at: iso(now + resetIn), observed_at: iso(now), age_s: 0, words: "Read just now" };
  return { label, credential, role, priority: 50, weekly: m, fable: { ...m, pct: null as number | null, state: "none" }, read_at: iso(now), stale: false };
}
const burnOf = (per: number | null, nextPct: number | null) => ({ weekly: { per_hour: per, run_out: null, next_reset: { pct: nextPct, projected: per !== null },
  outlook: { kind: per === null ? "unknown" : "runs-out" }, pace_24h: { per_hour: per === null ? null : per / 2 } } });

test("the pool adds both accounts out of 200%, and is empty only when both are", () => {
  const T1 = now + 7 * D;
  const a = account("heyman.net", "a", 80, 5 * D, "fable"), b = account("etanface", "b", 14, 6 * D);
  const models = [TL.accountModel(a, burnOf(1, 100), [], T1), TL.accountModel(b, burnOf(2, 100), [], T1)];
  const pool = TL.poolModel(models, now, T1);
  expect(pool.cap).toBe(200);
  expect(TL.poolHeadline([a, b], now).used).toBe(94); // 106% of 200% left
  expect(pool.rec.at(-1).v).toBe(94); // the chart's recorded line ends at the headline
  // heyman.net is full after 20 h, etanface after 43 h; the pool is empty when the second one is.
  expect(pool.poolEmpty).toBe(now + 43 * H);
  const st = TL.poolStats(models, pool, now, T1, "at the last 3 h pace");
  expect(st.burn.value).toBe("3%/h");
  expect(st.burn.sub).toBe("both accounts together");
  expect(st.nextReset.gain).toBe("+100%");
  expect(st.nextReset.sub).toStartWith("heyman.net, in 5 d");
});

test("an account whose pace is unknown is held flat in the pool, and the card says so", () => {
  const T1 = now + 7 * D;
  const models = [TL.accountModel(account("heyman.net", "a", 50, 5 * D), burnOf(1, 100), [], T1),
    TL.accountModel(account("etanface", "b", 10, 6 * D), burnOf(null, 10), [], T1)];
  const pool = TL.poolModel(models, now, T1);
  expect(pool.notes).toEqual(["etanface's pace unknown, held flat"]);
  expect(pool.poolEmpty).toBeNull();
  const st = TL.poolStats(models, pool, now, T1, "at the last 3 h pace");
  // An unknown pace leaves the pool's empty time unknown (R-236 #3), never "Not by <date>".
  expect(st.poolEmpty).toEqual({ value: "Unknown", sub: "etanface's pace unknown" });
  expect(st.burn.sub).toBe("etanface's pace unknown");
});

test("recorded line: a reset is a vertical step labelled with what it gave back; a quiet gap is held flat", () => {
  const z = now - 10 * H;
  const rows = [
    { credential: "a", hour: iso(now - 14 * H), read_at: iso(now - 13.5 * H), pct: 90, reset_at: iso(z) },
    { credential: "a", hour: iso(now - 13 * H), read_at: iso(now - 12.5 * H), pct: 95, reset_at: iso(z) },
    { credential: "a", hour: iso(now - 3 * H), read_at: iso(now - 2.5 * H), pct: 4, reset_at: iso(now + 6 * D) },
  ];
  const r = TL.recorded(rows, "pct", null);
  expect(r.steps).toEqual([{ t: z, gain: 95 }]);
  const pts = r.pts.map((p: any) => [p.t - now, p.v]);
  expect(pts).toContainEqual([-10 * H, 95]);
  expect(pts).toContainEqual([-10 * H, 0]);
  expect(pts).toContainEqual([-3 * H, 0]); // held at zero until the hour it was read again
});

test("projection fills to 100% used, waits empty until the reset, then starts again from zero", () => {
  const p = TL.projection({ t: now, v: 80 }, 2, now + 20 * H, now + 30 * H);
  expect(p.empty).toEqual({ from: now + 10 * H, to: now + 20 * H });
  expect(p.resets).toEqual([{ t: now + 20 * H, gain: 100 }]);
  expect(TL.valueAt(p.pts, now + 25 * H, "after")).toBe(10);
});

test("runway counts through resets; drain ignores the drop at a reset", () => {
  const m = { pct: 50, state: "fresh", reset_at: iso(now + 100 * H), observed_at: iso(now) };
  expect(TL.runway(m, { per_hour: 1 }, now).value).toBe("2 d 2 h");
  expect(TL.runway(m, { per_hour: 0.1 }, now).value).toBe("Over 14 days");
  expect(TL.runway(m, { per_hour: null }, now).value).toBe("Pace unknown");
  const line = [{ t: now, v: 90 }, { t: now + 0.5 * H, v: 95 }, { t: now + 0.5 * H, v: 0 }, { t: now + H, v: 3 }];
  expect(TL.drain(line, now, now + H)).toEqual([{ t: now + 0.5 * H, v: 8 }]);
});

test("other labs from /api/tools: stale is said in words, a fresh reading is not marked", () => {
  const v = TL.vendorsFromTools({ m4: { generated_at: iso(now - 60_000) }, rows: [
    { tool: "codex", pct: 62, window: "7d", resets_at: iso(now + D), observed_at: iso(now), mark: "OK", why: null },
    { tool: "antigravity", pct: null, window: null, resets_at: null, observed_at: null, mark: "UNKNOWN", why: "usage unavailable" },
    { tool: "cursor", pct: 57, window: "7d", resets_at: iso(now + D), observed_at: iso(now - 3 * H), mark: "STALE", why: "reading 3 h old" },
  ] }, now);
  expect(v.vendors.codex).toMatchObject({ name: "Codex", pct: 62, stale: false, stale_reason: null });
  expect(v.vendors.antigravity).toMatchObject({ name: "Antigravity", stale: true, stale_reason: "No usage reading available" });
  expect(v.vendors.cursor.stale_reason).toBe("Reading 3 h old");
  expect(v.vendors.cursor.name).toBe("Grok Build");
  expect(Object.keys(v.vendors)).toEqual(["codex", "cursor", "antigravity"]); // /api/vendors' documented keys
});

// ---------- R-236 (round 2): the reviewer's offline fixtures ----------
const MIN = 60_000;
const rng = { now, T0: now - 8 * D, T1: now + 7 * D };
const WIN = "at the last 3 h pace";
function acctAt(label: string, used: number | null, readAgo: number, state = "fresh", resetIn = 100 * H) {
  const m = { state, pct: used, status: "allowed", reset_at: iso(now + resetIn), observed_at: iso(now - readAgo), age_s: readAgo / 1000, words: "" };
  return { label, credential: label, role: "other", priority: 50, weekly: m, fable: { pct: null, state: "none" }, read_at: iso(now - readAgo), stale: state !== "fresh" };
}
const paceOf = (label: string, per: number | null, kind: string, o: any = {}) => ({ label, credential: label,
  weekly: { per_hour: per, span_min: o.span ?? 120, outlook: { kind }, run_out: o.runOut ?? null, next_reset: { pct: null, projected: false },
    pace_24h: o.p24 === undefined ? { per_hour: per } : o.p24 } });
const overview = (accounts: any[], burn: any, history: any = []) => ({ as_of: iso(now), accounts, burn, history, limits: { paceMinSpanMin: 15 } });

test("the combined gap starts at the earliest current account week or the visible start, whichever is later", () => {
  const a = acctAt("a", 20, 0, "fresh", 6 * D), b = acctAt("b", 30, 0, "fresh", 4 * D);
  const rows = [a, b].map(({ credential, weekly }) => ({ credential, hour: iso(now - 8 * H),
    read_at: iso(now - 8 * H), pct: 10, reset_at: weekly.reset_at }));
  const gaps = (T0: number) => TL.claudeLab(overview([a, b], [], rows), { ...rng, T0 }, WIN).chart.gaps;
  const gap = { from: now - 3 * D, to: now - 8 * H, label: "No combined readings" };
  expect(gaps(rng.T0)).toEqual([gap]);
  expect(gaps(now - D)).toEqual([{ ...gap, from: now - D }]);
  expect(gaps(gap.to)).toEqual([]);
  b.weekly.reset_at = iso(now - H);
  expect(gaps(rng.T0)).toEqual([{ ...gap, from: now - D }]);
  a.weekly.reset_at = iso(now + 7 * D - 2 * H);
  expect(gaps(rng.T0)).toEqual([]); // The pool already had readings when the week began.
  b.weekly.reset_at = iso(now + D);
  b.weekly.state = "stale";
  a.weekly.reset_at = "";
  expect(gaps(rng.T0)).toEqual([]); // Neither account has a reliable week start.
});

test("R-236 #1: the headline is the sum of the current meters, whatever their read times", () => {
  const a = acctAt("a", 80, 9 * MIN), b = acctAt("b", 14, 0);
  expect(TL.poolHeadline([a, b], now)).toMatchObject({ used: 94, cap: 200 });
  const burn = [paceOf("a", 1, "runs-out", { runOut: iso(now + 20 * H) }), paceOf("b", 2, "runs-out", { runOut: iso(now + 43 * H) })];
  const rows = [{ credential: "a", hour: iso(now - H), read_at: iso(now - 30 * MIN), pct: 70, reset_at: a.weekly.reset_at },
    { credential: "b", hour: iso(now - H), read_at: iso(now - 30 * MIN), pct: 0, reset_at: b.weekly.reset_at }];
  const lab = TL.claudeLab(overview([a, b], burn, rows), rng, WIN);
  expect(lab.cap - lab.used).toBe(106);
  // The chart is reconciled to the same figure: its recorded line ends at the headline.
  expect(lab.chart.remaining.rec.at(-1).v).toBe(106);
  // History unavailable: the headline still stands.
  const bare = TL.claudeLab(overview([a, b], burn, { error: "History source unavailable" }), rng, WIN);
  expect(bare.cap - bare.used).toBe(106);
});

test("R-236 #2: a stale account is named on the pool card with its read age", () => {
  const lab = TL.claudeLab(overview([acctAt("heyman.net", 80, MIN), acctAt("etanface", 14, 2 * H, "stale")],
    [paceOf("heyman.net", 1, "runs-out", { runOut: iso(now + 20 * H) }), paceOf("etanface", null, "unknown")]), rng, WIN);
  expect(lab.freshness).toEqual({ fresh: false, words: "Not a fresh total: etanface last read 2 h ago" });
  expect(lab.cap - lab.used).toBe(106);
});

test("R-236 #3: unknown stays unknown; only the API's outlook earns 'Not by' and 'None before reset'", () => {
  const one = (m: any, b: any) => TL.claudeLab(overview([m], [b]), rng, WIN).st;
  const unknown = one(acctAt("a", 50, 0), paceOf("a", null, "unknown"));
  expect(unknown.poolEmpty.value).toBe("Unknown");
  expect(unknown.firstEmpty.value).toBe("Unknown");
  expect(unknown.burn.value).toBe("Unknown");
  const short = one(acctAt("a", 50, 0), paceOf("a", null, "unknown", { span: 4 }));
  expect(short.burn.sub).toBe("a: only 4 min of readings (needs 15)");
  const failed = TL.claudeLab(overview([acctAt("a", 50, 0)], { error: "Burn source unavailable" }), rng, WIN).st;
  for (const k of ["poolEmpty", "firstEmpty", "burn"]) expect([k, failed[k].value, failed[k].sub]).toEqual([k, "Unknown", "pace readings did not load"]);
  const empty = one(acctAt("a", 100, 0), paceOf("a", null, "out"));
  expect(empty.firstEmpty.value).toBe("Now");
  expect(empty.firstEmpty.sub).toStartWith("a is used up; back ");
  // R-236 r2: an already-empty pool is empty NOW, not at its refill time (with a null and a measured pace).
  for (const per of [null, 1]) {
    const allOut = TL.claudeLab(overview([acctAt("a", 100, 0), acctAt("b", 100, 0)], [paceOf("a", per, "out"), paceOf("b", per, "out")]), rng, WIN).st;
    expect(allOut.poolEmpty.value).toBe("Now");
    expect(allOut.poolEmpty.sub).toStartWith("every account is used up; first back ");
  }
  const lasts = one(acctAt("a", 10, 0), paceOf("a", 0.1, "lasts", { runOut: "not before reset" }));
  expect(lasts.poolEmpty.value).toStartWith("Not by ");
  expect(lasts.firstEmpty.value).toBe("None before reset");
  // Partial knowledge: one account has never been read. The figure covers only what was read, and says so.
  const part = TL.claudeLab(overview([acctAt("heyman.net", 40, 0), acctAt("etanface", null, 0, "none")],
    [paceOf("heyman.net", 1, "runs-out", { runOut: iso(now + 60 * H) }), paceOf("etanface", null, "unknown")]), rng, WIN);
  expect([part.used, part.cap]).toEqual([40, 100]);
  expect(part.st.poolEmpty.value).toBe("Unknown");
  expect(part.st.poolEmpty.sub).toBe("etanface: no reading yet");
  expect(part.caveats).toContain("etanface has no reading yet, so it is not in this total");
});

test("R-236 #4: no invented 24 h pace", () => {
  const lab = TL.claudeLab(overview([acctAt("a", 50, 0)], [paceOf("a", 2, "runs-out", { runOut: iso(now + 25 * H), p24: null })]), rng, WIN);
  expect(lab.chart.remaining.proj24).toBeNull();
  expect(TL.tipText(now + H, 48, false, false, null)).toBe(`${TL.dayHm(now + H)} · 48% left · projected · 24 h pace unavailable`);
  expect(TL.tipText(now + H, 48, false, false, 49)).toEndWith("· 49% at the 24 h pace");
});

test("R-236 #5: a hung request hits its deadline; a failed refresh says when the last good read was", async () => {
  const never = () => new Promise(() => {});
  const t0 = Date.now();
  await expect(TL.timedJSON(never, "/api/overview", 50)).rejects.toThrow("deadline");
  expect(Date.now() - t0).toBeLessThan(1000);
  expect(TL.refreshWords(now - 5 * MIN, now, ["Claude, agents and spend"]))
    .toBe(`Last successful read ${TL.hm(now - 5 * MIN)}; refresh failed at ${TL.hm(now)} (Claude, agents and spend)`);
  expect(TL.refreshWords(null, now, ["Claude, agents and spend"])).toBe(`The data did not load; refresh failed at ${TL.hm(now)}. Refresh to try again.`);
});

test("orc #8: a lab with too little history gets the compact card and one plain line; 2 h brings the chart back", () => {
  const a = acctAt("a", 50, 0);
  const burn = [paceOf("a", 1, "runs-out", { runOut: iso(now + 50 * H) })];
  const row = (h: number) => ({ credential: "a", hour: iso(now - h * H), read_at: iso(now - h * H + 30 * MIN), pct: 48, reset_at: a.weekly.reset_at });
  const thin = TL.claudeLab(overview([a], burn, [row(1)]), rng, WIN);
  expect(thin.compact).toBe("No chart yet: 1 h of history; the chart needs 2 h and appears on its own then.");
  expect(TL.claudeLab(overview([a], burn, [row(2), row(1)]), rng, WIN).compact).toBeNull();
  expect(TL.claudeLab(overview([a], burn, { error: "x" }), rng, WIN).compact).toBe("No chart: the usage history did not load. It comes back with the next good refresh.");
  const codex = TL.vendorLab("codex", "Codex", { vendors: { codex: { name: "Codex", pct: 62, window: "7d", resets_at: iso(now + D), observed_at: iso(now), stale: false } } }, rng);
  expect(codex.compact).toBe("No chart: tokenlayer keeps no Codex history yet, only this reading.");
  // No reading: the header carries the reason; the line doesn't repeat it.
  const grok = TL.vendorLab("cursor", "Grok Build", { vendors: { cursor: { name: "Grok Build", pct: null, stale: true, stale_reason: "No usage reading available" } } }, rng);
  expect([grok.why, grok.compact]).toEqual(["No reading", "No chart: there is no Grok Build reading to draw."]);
});

 test("held meter uses the unchanged line and stays current in the pool", () => {
  const a = account("account-a", "a", 4, 5 * D);
  const words = "Unchanged since 15:11: no Fable request has gone through tokenlayer to this account since then";
  a.weekly = {...a.weekly, state: "held", words};
  expect(TL.heldWords(a.weekly)).toBe(words);
  expect(TL.heldWords({...a.weekly, state: "stale"})).toBeNull();
  expect(TL.poolHeadline([a], now).stale).toEqual([]);
});

test("each vendor suppresses stale or expired quota and explains the last observation", () => {
  for (const id of ["codex", "cursor", "antigravity", "kiro"]) {
    const r = {pct:100, window:"7d", observed_at:iso(now - MIN), resets_at:iso(now + D), stale:true, stale_reason:"Source marked this reading stale"};
    const model = (reading: object, response = {}) => TL.vendorLab(id,id,{...response,vendors:{[id]:reading}},rng);
    for (const lab of [model(r),model({...r, stale:false, resets_at:iso(now)})]) {
      expect(lab.used).toBeNull();
      expect(lab.st.nextReset.value).toBe("Unknown");
      expect(lab.why).toMatch(/^No reading since .+; [a-z]/);
    }
  }
});

test("Antigravity computes pace and reset separately for both named pools", () => {
  const since = (h: number) => iso(now - h * H);
  const rows = (pct: number) => [1,2].map(h => ({hour:since(h),read_at:since(h),window:"7d",pct: pct - h}));
  const r = { pct:80, window:"7d", observed_at:iso(now), resets_at:iso(now + D), stale:false,
    windows:[{id:"gemini",pct:20,window:"7d",resets_at:iso(now + 2 * D)},
      {id:"other",pct:80,window:"7d",resets_at:iso(now + D)}],
    history:rows(100), pool_history:{gemini:rows(20),other:rows(80)} };
  const model = () => TL.vendorLab("antigravity","Antigravity",{vendors:{antigravity:r}},rng);
  // Without agy's own file the card is built from the transfer's windows, each pool with its own recorded line.
  expect(model().pools.map((p: any) => [p.name,p.used,p.chart.st.burn.value,p.chart.st.nextReset.value])).toEqual([
    ["Gemini models",20,"1%/h",TL.dayHm(now + 2 * D)],
    ["Claude and GPT models",80,"1%/h",TL.dayHm(now + D)],
  ]);
  // The 5-hour window the transfer did not carry is an explicit "no reading", never a borrowed number.
  expect(model().pools[0].five).toMatchObject({ left: null, missing: true });
  r.windows[0]!.resets_at = iso(now);
  expect(model().pools.map((p: any) => p.used)).toEqual([null,80]);
});

test("fresh legacy Antigravity snapshots or tools rows give one combined meter", () => {
  const r = {pct:30,window:"7d",observed_at:iso(now - MIN),resets_at:iso(now + D),stale:false};
  const fromTools = TL.vendorsFromTools({rows:[{...r,tool:"antigravity",mark:"OK"}]},now);
  for (const payload of [{vendors:{antigravity:r}},fromTools]) {
    const lab = TL.vendorLab("antigravity","Antigravity",payload,rng);
    expect(lab.used).toBe(30);
    expect(lab.reset).toBe(now + D);
    expect(lab.pools).toBeUndefined();
    expect(lab.why).toBeNull();
  }
});

test("vendor cards retain the last reading on failed refresh until its stale limit or reset", () => {
  for (const id of ["codex", "cursor", "antigravity", "kiro"]) {
    const r = {pct:38,window:"7d",observed_at:iso(now - MIN),resets_at:iso(now + D),stale:false};
    const model = (reading?: object) => TL.vendorLab(id,id,{refresh_failed:true,vendors:{[id]:reading}},rng);
    expect(model(r)).toMatchObject({used:38,stale:false,why:`Last read ${TL.hm(now - MIN)}`});
    expect(model({...r,observed_at:iso(now - 10 * MIN)}).used).toBe(38);
    expect(model({...r,observed_at:iso(now - 10 * MIN - 1)}).used).toBeNull();
    expect(model({...r,resets_at:iso(now)}).used).toBeNull();
    expect(model().used).toBeNull();
  }
});

test("Antigravity hand quotas show reading age and yield to live data", () => {
  const read = now - 2 * H + 27 * 60_000;
  const reset = read + 3 * D + 13 * H;
  const hand_reading = { read_at: iso(read), pools: {
    gemini: { weekly_left: 100, five_hour_left: 80 },
    other: { weekly_left: 50, five_hour_left: 100, weekly_resets_at: iso(reset) },
  } };
  const lab = (now: number, live?: object) => TL.vendorLab("antigravity", "Antigravity",
    { hand_reading, vendors: { antigravity: live } }, { now, T0: now - D, T1: now + D });

  const hand = lab(read);
  expect(hand.why).toBe(`Read by hand, ${TL.dayDate(read)} ${TL.hm(read)}`);
  expect(hand.pools.map((p: any) => [p.poolId, p.cap - p.used])).toEqual([["gemini", 80], ["other", 50]]);
  expect(hand.pools[0].window).toBe("5h");
  expect(lab(reset).pools[1]).toMatchObject({ used: null, why: "Reset since the last hand reading" });
  expect(lab(read + 8 * D).why).toContain("8 d ago");

  const live = { pct: 25, observed_at: iso(read), resets_at: iso(read + D), stale: false, window: "7d" };
  expect(lab(read, live)).toMatchObject({ used: 25, why: null });
  expect(lab(read, { ...live, stale: true }).hand).toBe(true);
});

test("Antigravity hand quotas expire at the window length without an entered reset", () => {
  const read = now - 12 * H;
  const hand_reading = { read_at: iso(read), pools: {
    gemini: { weekly_left: 90, five_hour_left: 20 },
    other: { weekly_left: 50, five_hour_left: 100 },
  } };
  const gemini = (now: number) => TL.vendorLab("antigravity", "Antigravity", { hand_reading }, { ...rng, now }).pools[0];
  expect(gemini(read + 5 * H - 1)).toMatchObject({ used: 80, window: "5h" });
  for (const checkAt of [read + 5 * H, now]) {
    expect(gemini(checkAt)).toMatchObject({ used: 10, window: "7d", expiredWindow: "5h" });
  }
  expect(gemini(read + 7 * D - 1).used).toBe(10);
  expect(gemini(read + 7 * D)).toMatchObject({ used: null, why: "Reset since the last hand reading" });
});

test("Antigravity shows the five-hour reset note only when that window was more limiting", () => {
  const read = now - 6 * H;
  const pools = {
    gemini: { weekly_left: 100, five_hour_left: 100 },
    other: { weekly_left: 50, five_hour_left: 100 },
  };
  const model = () => TL.vendorLab("antigravity", "Antigravity", { hand_reading: { read_at: iso(read), pools } }, rng);
  expect(model().pools.map((p: any) => p.expiredWindow)).toEqual([undefined, undefined]);
  pools.other.five_hour_left = 30;
  expect(model().pools[1]).toMatchObject({ used: 50, window: "7d", expiredWindow: "5h" });
});

test("Antigravity keeps the other hand quota window when an entered reset passes", () => {
  const read = now - 2 * H;
  const reset = read + 2 * H;
  const hand_reading = { read_at: iso(read), pools: {
    gemini: { weekly_left: 20, five_hour_left: 75, weekly_resets_at: iso(reset) },
    other: { weekly_left: 50, five_hour_left: 30, weekly_resets_at: iso(read + 3 * D), five_hour_resets_at: iso(reset) },
  } };
  const model = (now: number) => TL.vendorLab("antigravity", "Antigravity", { hand_reading }, { ...rng, now });
  expect(model(reset - 1).pools[1]).toMatchObject({ used: 70, window: "5h" });
  expect(model(reset).pools[1]).toMatchObject({ used: 50, window: "7d", expiredWindow: "5h", why: null });
  expect(model(reset).pools[0]).toMatchObject({ used: 25, window: "5h", expiredWindow: "7d", why: null });
});

// Dashboard v3 A: the card reads agy's own /usage panel (read on the M1 every 10 minutes); the hand reading is the fallback.
const agyFile = (read: number, over: object = {}) => ({ read_at: iso(read), attempted_at: iso(read), last_error: null, pools: [
  { id: "gemini", label: "Gemini models", models: ["Gemini 4 Neon", "Gemini 4 Carbon"],
    weekly: { left_pct: 72.62, refreshes_at: iso(read + 6 * D + 6 * H + 20 * 60_000) }, five_hour: { left_pct: 96.1, refreshes_at: iso(read + 4 * H + 51 * 60_000) } },
  { id: "other", label: "Claude and GPT models", models: ["Claude Opus 5.5", "Claude Sonnet 5.5"],
    weekly: { left_pct: 50, refreshes_at: iso(read + 2 * D + 19 * H + 50 * 60_000) }, five_hour: { left_pct: 100, refreshes_at: null } }], ...over });
const handAt = (read: number) => ({ read_at: iso(read), pools: { gemini: { weekly_left: 100, five_hour_left: 100 }, other: { weekly_left: 50, five_hour_left: 100 } } });

test("Antigravity shows agy's panel: both pools, weekly and five-hour % left, refresh times and models", () => {
  const read = now - 8 * 60_000;
  const lab = TL.vendorLab("antigravity", "Antigravity", { agy_quota: agyFile(read), hand_reading: handAt(now - 18 * H) }, rng);
  expect(lab).toMatchObject({ auto: true, read, used: 50 });
  expect(lab.hand).toBeUndefined();
  expect(lab.pools.map((p: any) => [p.poolId, p.name, p.models.length, p.weekly.left, p.five.left])).toEqual([
    ["gemini", "Gemini models", 2, 72.62, 96.1], ["other", "Claude and GPT models", 2, 50, 100]]);
  expect(lab.pools[0].weekly.reset).toBe(read + 6 * D + 6 * H + 20 * 60_000);
  expect(lab.pools[1].five).toEqual({ left: 100, reset: NaN, refreshed: false, at: read }); // "Quota available"
  // A window past its refresh time has not been read since: no percentage until the next read.
  const file = agyFile(now - 10 * 60_000);
  file.pools[0].five_hour.refreshes_at = iso(now - 60_000);
  const later = TL.vendorLab("antigravity", "Antigravity", { agy_quota: file }, rng);
  expect(later.pools[0].five).toMatchObject({ left: null, refreshed: true });
  expect(later.pools[0].used).toBeCloseTo(27.38, 5); // the pool's weekly window still speaks
});

// Dashboard v3 A2: agy prints "Disabled: ..." for a pool whose weekly limit is used up; the card keeps that pool.
test("a pool whose weekly limit is used up shows 0% weekly left and its five-hour limit off until the weekly refresh", () => {
  const read = now - 8 * 60_000, weeklyAt = read + 2 * D + 16 * H + 43 * 60_000;
  const file = agyFile(read);
  file.pools[1] = { ...file.pools[1], weekly: { left_pct: 0, refreshes_at: iso(weeklyAt) },
    five_hour: { left_pct: null, refreshes_at: null, off: "weekly" } as any };
  const lab = TL.vendorLab("antigravity", "Antigravity", { agy_quota: file }, rng);
  expect(lab).toMatchObject({ auto: true, used: 100 });
  expect(lab.pools[1].weekly).toEqual({ left: 0, reset: weeklyAt, refreshed: false, at: read });
  expect(lab.pools[1].five).toEqual({ left: null, reset: weeklyAt, refreshed: false, off: "weekly", at: read });
  expect(lab.pools[1].used).toBe(100);
  // Past the weekly refresh both meters wait for the next read; the five-hour one no longer says "off".
  const after = TL.vendorLab("antigravity", "Antigravity", { agy_quota: agyFile(weeklyAt - 5 * 60_000, { pools: file.pools }) },
    { ...rng, now: weeklyAt + 60_000 });
  expect(after.pools[1].five).toEqual({ left: null, reset: weeklyAt, refreshed: true, at: weeklyAt - 5 * 60_000 });
});

// Owner correction: a read that timed out made the card drop both of agy's windows for an older source.
test("an automatic read older than 30 min keeps both windows of each pool, aged and never counted as current", () => {
  const hand_reading = handAt(now - 18 * H);
  const read = now - 45 * 60_000, tried = now - 5 * 60_000;
  const old = TL.vendorLab("antigravity", "Antigravity",
    { agy_quota: agyFile(read, { attempted_at: iso(tried), last_error: "timeout" }), hand_reading }, rng);
  expect(old).toMatchObject({ auto: true, fresh: false, read, failedAt: tried, used: null });
  expect(old.hand).toBeUndefined();
  expect(old.pools.map((p: any) => [p.poolId, p.weekly.left, p.weekly.old, p.five.left, p.five.old])).toEqual([
    ["gemini", 72.62, true, 96.1, true], ["other", 50, true, 100, true]]);
  // A window whose refresh has passed since that read is not a number any more.
  const file = agyFile(read);
  file.pools[0].five_hour.refreshes_at = iso(now - 60_000);
  expect(TL.vendorLab("antigravity", "Antigravity", { agy_quota: file }, rng).pools[0].five).toMatchObject({ left: null, refreshed: true });
  // The M4 transfer's newer current window replaces only that window; the rest keep agy's aged read.
  const sent = { observed_at: iso(now - 2 * 60_000), stale: false, pct: 40, window: "7d", resets_at: iso(now + D),
    windows: [{ id: "gemini", pct: 40, window: "7d", resets_at: iso(now + D) }] };
  const mixed = TL.vendorLab("antigravity", "Antigravity", { agy_quota: agyFile(read), vendors: { antigravity: sent } }, rng);
  expect(mixed.pools[0].weekly).toMatchObject({ left: 60, via: "T3 Code", at: now - 2 * 60_000 });
  expect(mixed.pools[0].five).toMatchObject({ left: 96.1, old: true });
  expect(mixed.used).toBe(40);
  // A hand reading newer than every automatic source still wins.
  expect(TL.vendorLab("antigravity", "Antigravity", { agy_quota: agyFile(now - 20 * H), hand_reading }, rng).hand).toBe(true);
});

test("a window agy reports full with a refresh one window after the read has not started", () => {
  const read = now - 8 * 60_000, file = agyFile(read);
  file.pools[0].five_hour = { left_pct: 100, refreshes_at: iso(read + 5 * H) };
  expect(TL.vendorLab("antigravity", "Antigravity", { agy_quota: file }, rng).pools[0].five).toMatchObject({ left: 100, idle: true });
});

test("a failed automatic read with no reading at all falls back to the hand reading and says so", () => {
  const hand_reading = handAt(now - 18 * H);
  const tried = now - 2 * 60_000;
  const failed = TL.vendorLab("antigravity", "Antigravity",
    { agy_quota: { read_at: null, pools: [], attempted_at: iso(tried), last_error: "not-ready" }, hand_reading }, rng);
  expect(failed.why).toEndWith(`· automatic read failed ${TL.hm(tried)}: agy did not open`);
  // A fresh reading whose latest retry failed still shows, and names the failure.
  const retry = TL.vendorLab("antigravity", "Antigravity",
    { agy_quota: agyFile(now - 12 * 60_000, { attempted_at: iso(tried), last_error: "timeout" }) }, rng);
  expect(retry).toMatchObject({ auto: true, failedAt: tried, failWords: "agy did not answer in time" });
  // No agy file at all: the hand reading, exactly as before.
  expect(TL.vendorLab("antigravity", "Antigravity", { hand_reading }, rng).why).toBe(`Read by hand, ${TL.dayDate(now - 18 * H)} ${TL.hm(now - 18 * H)}`);
});

// Review #302 B2: a current agy read whose window is missing or past its refresh must not hide a usable transfer
// window; a genuine 0 and an explicit off from agy stay authoritative. Each pool and window on its own.
test("each pool's window falls to a current transfer window when agy's is missing or reset, never over a 0 or off", () => {
  const read = now - 5 * 60_000, sentAt = now - 60_000;
  const row = (poolId: string, window: string) => ({ observed_at: iso(sentAt), stale: false, pct: 15, window, resets_at: iso(now + 2 * H),
    windows: [{ id: poolId, pct: 15, window, resets_at: iso(now + 2 * H) }] });
  const cases = [["gemini", 0], ["other", 1]] as const;
  for (const [poolId, i] of cases) for (const [key, slot, window] of [["weekly", "weekly", "7d"], ["five_hour", "five", "5h"]] as const) {
    for (const state of ["missing", "expired"] as const) {
      const file = agyFile(read);
      file.pools[i][key] = state === "missing" ? { left_pct: null, refreshes_at: null } as any
        : { left_pct: 40, refreshes_at: iso(now - 60_000) };
      const lab = TL.vendorLab("antigravity", "Antigravity", { agy_quota: file, vendors: { antigravity: row(poolId, window) } }, rng);
      expect([poolId, key, state, lab.pools[i][slot]]).toEqual([poolId, key, state,
        expect.objectContaining({ left: 85, via: "T3 Code", at: sentAt })]);
      // The other window of that pool, and the other pool, keep agy's own current read.
      const other = slot === "weekly" ? "five" : "weekly";
      expect(lab.pools[i][other].via).toBeUndefined();
      expect(lab.pools[1 - i].weekly.via).toBeUndefined();
    }
    // Controls: agy's fresh genuine 0 and explicit off stay, even with a newer transfer number for that window.
    const zero = agyFile(read);
    zero.pools[i].weekly = { left_pct: 0, refreshes_at: iso(now + D) };
    expect(TL.vendorLab("antigravity", "Antigravity", { agy_quota: zero, vendors: { antigravity: row(poolId, "7d") } }, rng)
      .pools[i].weekly).toMatchObject({ left: 0, at: read });
    const off = agyFile(read);
    off.pools[i].five_hour = { left_pct: null, refreshes_at: null, off: "unknown" } as any;
    const offLab = TL.vendorLab("antigravity", "Antigravity", { agy_quota: off, vendors: { antigravity: row(poolId, "5h") } }, rng);
    expect(offLab.pools[i].five).toMatchObject({ left: null, off: "unknown" });
    expect(offLab.pools[i].five.via).toBeUndefined();
  }
  // A transfer window past its own reset, or a transfer row over 10 min old, is not a usable reading.
  const file = agyFile(read);
  file.pools[0].weekly = { left_pct: null, refreshes_at: null } as any;
  const expired = { ...row("gemini", "7d"), windows: [{ id: "gemini", pct: 15, window: "7d", resets_at: iso(now - 1) }] };
  expect(TL.vendorLab("antigravity", "Antigravity", { agy_quota: file, vendors: { antigravity: expired } }, rng).pools[0].weekly.via).toBeUndefined();
  const old = { ...row("gemini", "7d"), observed_at: iso(now - 11 * 60_000) };
  expect(TL.vendorLab("antigravity", "Antigravity", { agy_quota: file, vendors: { antigravity: old } }, rng).pools[0].weekly.via).toBeUndefined();
});

// Owner 5 Dec 08:26: a single account at 0% left, last read Fri 14:14, held (no request since), reset Sunday. The line
// stopped at the reading and left an empty stretch to Now. The held run carries the level from the real reading to Now.
test("a held account's chart carries its level from the real reading to Now, bounded by its reset and the chart's end", () => {
  const obs = now - 18 * H, reset = now + 19 * H, T0 = now - 8 * D, T1 = now + 6 * D;
  const a = account("etanface", "b", 100, 0);
  a.weekly = { ...a.weekly, state: "held", pct: 100, observed_at: iso(obs), reset_at: iso(reset), age_s: 18 * 3600,
    words: "Unchanged since Fri 14:14 IST: no Claude request has gone through tokenlayer to this account since then" };
  const rows = [3, 2, 1].map((h) => ({ credential: "b", hour: iso(obs - h * H - H), read_at: iso(obs - h * H), pct: 100 - h, reset_at: iso(reset) }))
    .concat([{ credential: "b", hour: iso(obs - H / 2), read_at: iso(obs), pct: 100, reset_at: iso(reset) }]);
  const lab = (m: any, rng: any) => TL.accountLab(TL.accountModel(m, burnOf(null, 100), rows, rng.T1), rng);
  const held = lab(a, { T0, T1, now });
  // The recorded line still ends on the real reading: its time is not moved to Now.
  expect(held.chart.remaining.rec.at(-1)).toEqual({ t: obs, v: 0 });
  expect(held.chart.remaining.held).toEqual([{ t: obs, v: 0 }, { t: now, v: 0 }]);
  // No request reached the account while held: its drain there is a proven 0 %/h.
  expect(held.chart.drain.held).toEqual([{ t: obs, v: 0 }, { t: now, v: 0 }]);
  // Bounded by the reset (a client clock past it) and by the chart's end (an earlier week on screen).
  expect(lab(a, { T0, T1, now: reset + H }).chart.remaining.held.at(-1).t).toBe(reset);
  expect(lab(a, { T0: T0 - 14 * D, T1: obs + H, now }).chart.remaining.held.at(-1).t).toBe(obs + H);
  // A stale or fresh reading is never held: an unproven stretch stays empty.
  expect(lab({ ...a, weekly: { ...a.weekly, state: "stale" } }, { T0, T1, now }).chart.remaining.held).toBeNull();
  expect(lab({ ...a, weekly: { ...a.weekly, state: "fresh" } }, { T0, T1, now }).chart.remaining.held).toBeNull();
  // The tooltip names a held point for what it is.
  expect(TL.heldTip(now - H, 0, obs, false)).toBe(`${TL.dayHm(now - H)} · 0% left · held, unchanged since ${TL.dayHm(obs)}`);
  expect(TL.heldTip(now - H, 0, obs, true)).toBe(`${TL.dayHm(now - H)} · 0%/h drain · held, no requests since ${TL.dayHm(obs)}`);
});

test('inferred reset draws a step to full and a separate inferred run to Now, also in the pool',()=>{
 const at=now-2*H, next=at+7*D, a=account('fixture','a',0,next-now);
 a.weekly={...a.weekly,state:'inferred-full',basis:'inferred',inferred_from:iso(at),inferred_at:iso(now),observed_at:iso(now-3*H)} as any;
 const rows=[{credential:'a',hour:iso(now-3*H),read_at:iso(now-3*H),pct:100,reset_at:iso(at)}];
 const model=TL.accountModel(a,burnOf(null,0),rows,now+7*D);
 expect(model.lines[0].rec.pts).toContainEqual({t:at,v:0});
 expect(model.lines[0].rec.inferred).toEqual([{t:at,v:0},{t:now,v:0}]);
 const pool=TL.poolModel([model],now,now+7*D);
 expect(pool.rec).toContainEqual(expect.objectContaining({t:at,v:0}));
 expect(TL.fablePool([{...a,fable:a.weekly}],now).left).toBe(100);
});

test('a week that has not begun says so: no reset time is missing, and none is invented', () => {
  const T0 = now - 8 * D, T1 = now + 7 * D, words = "Nothing used yet. The week starts with the next request.";
  const a = account("fixture-a", "a", 0, 5 * D), b = account("fixture-b", "b", 40, 5 * D);
  a.weekly = { ...a.weekly, reset_at: null, idle: true, words } as any;
  a.fable = a.weekly as any; b.fable = b.weekly;
  const burn = burnOf(null, null), models = [a, b].map(x => TL.accountModel(x, burn, [], T1));
  expect(TL.heldWords(a.weekly)).toBe(words);
  expect(TL.runway(a.weekly, burn.weekly, now)).toEqual({ value: "Pace unknown", sub: "The week starts with the next request" });
  const notSet = { gain: null, value: "Not set yet", sub: "the week starts with the next request" };
  expect(TL.accountLab(models[0], { T0, T1, now }).st.nextReset).toEqual(notSet);
  expect(TL.poolStats([models[0]], null, now, T1, "").nextReset).toEqual(notSet);
  expect(TL.poolStats(models, null, now, T1, "").nextReset.sub).toStartWith("fixture-b, in 5 d"); // A known reset still leads.
  expect(TL.poolStats(models, null, now, T1, "").burn.sub).toContain("fixture-a: nothing used yet, so no pace");
  expect(TL.fablePool([a, b], now)).toMatchObject({ left: 160, cap: 200, parts: [{ idle: true, held: words }, { held: null }] });
  // An old reading of it is only an old reading.
  const old = { ...a, fable: { ...a.weekly, state: "stale" } };
  expect(TL.heldWords(old.fable)).toBeNull();
  expect(TL.fablePool([old], now).parts[0].idle).toBeUndefined();
});

test('Fable pool includes a measured half allowance and a full inferred account (150 of 200 left)',()=>{
 const a=account('fixture-a','a',70,4*D),b=account('fixture-b','b',0,5*D);
 a.fable={...a.weekly,pct:50};
 b.fable={...b.weekly,pct:0,state:'inferred-full'};
 expect(TL.fablePool([a,b],now)).toMatchObject({left:150,cap:200,current:2});
});
