// The overview's forecasts agree with the readings beside them (s14 findings 4, 5 and 7), on the page's own functions
// (src/dashboard/overview.js in a vm with no DOM) and invented readings: a used-up account is empty now, a line ends at a
// reset nothing is known after, and a window without a reset time never wins a tie from one that has it.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { overviewSource } from "../../src/dashboard/overview-source";
import { arrangement, cappedUntil, meterCapped } from "../../src/dashboard/advice";
import { meter, outlook, pace as paceOf, type Meter } from "../../src/dashboard/overview";
import { recommend } from "../../src/dashboard/server";
import { usageSummary } from "../../src/dashboard/usage-api";
import { bindingWindow } from "../../src/dashboard/vendors";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite });
runInContext(overviewSource(readFileSync("src/dashboard/overview.js", "utf8")), context);
const TL = context.TL;
const MIN = 60_000, H = 3_600_000, D = 24 * H;
const now = Math.floor(Date.now() / H) * H; // on the hour, so the spans below are whole
const iso = (t: number) => new Date(t).toISOString();
const rng = { now, T0: now - 7 * D, T1: now + 7 * D };

// ---------- 1. runway of an account that is already used up ----------
const weekly = (o: object = {}) => ({ pct: 100, state: "fresh", status: "allowed", reset_at: iso(now + 24 * H), observed_at: iso(now - MIN), ...o });
const pace = (per: number | null) => ({ per_hour: per });

test("a current reading at 100% is empty now, whatever the pace says", () => {
  for (const state of ["fresh", "held"]) for (const per of [2, 0, null]) {
    const r = TL.runway(weekly({ state }), pace(per), now);
    expect({ state, per, value: r.value, at: r.at }).toEqual({ state, per, value: "Empty now", at: now });
    expect(r.sub).toStartWith("Resets ");
  }
  expect(TL.runway(weekly(), undefined, now).value).toBe("Empty now"); // the pace readings did not load
  expect(TL.runway(weekly({ reset_at: null }), pace(2), now)).toEqual({ value: "Empty now", sub: "Reset time unknown", at: now });
  // An account Claude refuses now is used up below 100% too, on the server (overview.ts outlook) and in First empty.
  expect(TL.runway(weekly({ pct: 97, status: "rejected" }), pace(0), now).value).toBe("Empty now");
  expect(TL.runway(weekly({ pct: 99.9 }), pace(null), now).value).toBe("Pace unknown"); // nearly used up is not used up
});

test("inferred, unread and past-reset meters never say empty now", () => {
  expect(TL.runway(weekly({ state: "inferred-full", pct: 0 }), pace(null), now).value).toBe("100% left · inferred");
  expect(TL.runway(weekly({ state: "none", pct: null }), pace(2), now).value).toBe("Unknown");
  expect(TL.runway(weekly({ reset_at: iso(now - 1000) }), pace(null), now).value).toBe("Pace unknown");
});

// One rule, said in two places (outlook on the server, runway on the page): 100% is used up until its reset, at any age of
// the reading; a refusal below 100% only while the reading is fresh, since a refusal can end with nothing here seeing it.
test("the server and the page agree on what is used up, for every kind of reading", () => {
  const resets = { ahead: iso(now + 24 * H), past: iso(now - H), missing: null };
  const out: string[] = [];
  let walked = 0;
  for (const state of ["fresh", "held", "stale"] as const) for (const status of ["allowed", "rejected"]) for (const pct of [0, 97, 100])
    for (const [reset, reset_at] of Object.entries(resets)) for (const per of [null, 0, 0.1]) {
      const m = { ...weekly({ state, status, pct, reset_at }), age_s: 60, words: "" } as Meter;
      const p = { ...paceOf([], m, now), per_hour: per, empty_at: per ? iso(now + (100 - pct) / per * H) : null };
      const server = outlook(m, p, now), page = TL.runway(m, p, now), row = `${state} ${status} ${pct} ${reset} ${per}`;
      const want = reset !== "past" && (pct === 100 || (state === "fresh" && status === "rejected"));
      expect({ row, server: server.kind === "out", page: page.value === "Empty now" && page.at === now }).toEqual({ row, server: want, page: want });
      if (want) out.push(row);
      walked++;
    }
  expect([walked, out.length]).toEqual([162, 48]);
});

test("yesterday's refusal at 97% with no request since is judged by its percent and pace", () => {
  const reading = { utilization: 0.97, status: "rejected", reset: iso(now + 24 * H), observed_at: iso(now - 20 * H) };
  const m = meter(reading, now, { requests: 0, model: "Claude" });
  expect([m.state, m.pct, m.status]).toEqual(["held", 97, "rejected"]);
  const p = paceOf([], m, now);
  expect(outlook(m, p, now).kind).toBe("unknown");
  expect(TL.runway(m, p, now).value).toBe("Pace unknown");
  // The same refusal read a minute ago still says used up.
  const fresh = meter({ ...reading, observed_at: iso(now - MIN) }, now);
  expect([outlook(fresh, p, now).kind, TL.runway(fresh, p, now).value]).toEqual(["out", "Empty now"]);
});

test("the routing advice takes a refusal below 100% as true only while its reading is current", () => {
  const reset = iso(now + 48 * H), q = (o: object = {}) => ({ utilization: 0.97, status: "rejected", reset, stale: false, ...o });
  const fresh = q(), held = q({ held: true }), stale = q({ stale: true }), full = q({ utilization: 1, stale: true });
  expect([fresh, held, stale, full].map((m) => meterCapped(m))).toEqual([true, false, false, true]);
  expect([fresh, held, stale, full].map((m) => cappedUntil(m, now))).toEqual([Date.parse(reset), null, null, Date.parse(reset)]);
  const room = q({ utilization: 0.1, status: "allowed" });
  const plan = (weekly: any) => arrangement([{ email: "a", status: "active", weekly: room, fable: room },
    { email: "b", status: "active", weekly, fable: room }] as any, now);
  expect([fresh, held, stale, full].map((m) => plan(m).why)).toEqual(["room", null, "stale", "room"]);
  const rescue = (weekly: any) => recommend({ email: "b", weekly, fable: room }, now);
  expect([fresh, held, stale, full].map((m) => rescue(m).reason.includes("weekly cap reached"))).toEqual([true, false, false, true]);
  expect(rescue(stale).verdict).toBe("UNKNOWN");
});

test("the account card and the shortest-runway order follow the reading", () => {
  const account = (credential: string, pct: number) => ({ label: credential, credential, role: "other", weekly: weekly({ pct }),
    fable: { pct: null, state: "none" }, read_at: iso(now - MIN) });
  const model = (credential: string, pct: number, per: number | null) =>
    TL.accountModel(account(credential, pct), { weekly: { ...pace(per), pace_24h: pace(per) } }, [], rng.T1);
  const out = model("out", 100, null), soon = model("soon", 90, 2), later = model("later", 50, 0.1);
  const lab = TL.accountLab(out, rng, null);
  expect([lab.runwayStat.value, lab.st.poolEmpty.value, lab.st.nextReset.gain]).toEqual(["Empty now", "Empty now", "+100%"]);
  const keys = [later, soon, out].map((m) => ({ id: m.acct.credential, runway: TL.sortKeys({ cap: 100, used: m.acct.weekly.pct, models: [m] }, now).runway }));
  expect(keys.sort((a, b) => a.runway - b.runway).map((k) => k.id)).toEqual(["out", "soon", "later"]);
  // Routed accounts keep the route's own answer.
  const routed = TL.accountLab(out, rng, { fillFirst: true, demand: 1, routes: { out: { pts: [{ t: now, v: 100 }], resets: [] } } });
  expect([routed.runwayStat.value, routed.runwayStat.sub]).toEqual(["Empty now", "derived from fill-first routing, hub order"]);
});

// ---------- 2. a window whose next start is unknown ----------
const reading = (window: string, o: any = {}) => ({ pct: 30, observed_at: iso(now), resets_at: iso(now + H), window, stale: false,
  history: [26, 28].map((pct, i) => ({ hour: iso(now - (2 - i) * H), read_at: iso(now - (2 - i) * H), pct, window, reset_at: null })), ...o });
const lab = (window: string, o: any = {}) => TL.vendorLab("codex", "Codex", { vendors: { codex: reading(window, o) } }, rng);
const left = (pts: any[]) => pts.map((p) => [(p.t - now) / H, Math.round(p.v * 10) / 10]);

test("a five-hour window's line ends at its reset: what comes after starts at first use, which nobody knows", () => {
  const five = lab("5h");
  expect(five.st.burn.value).toBe("2%/h");
  expect(left(five.chart.remaining.proj)).toEqual([[0, 70], [1, 68], [1, 100]]);
  expect(left(five.chart.remaining.proj24)).toEqual([[0, 70], [1, 68], [1, 100]]);
  expect(five.st.poolEmpty).toEqual({ value: "None before reset", sub: "at the last 3 h pace" });
  expect(five.steps.map((s: any) => (s.t - now) / H)).toEqual([1]);
  // A run-out before the reset is still said.
  expect(lab("5h", { pct: 99 }).st.poolEmpty.value).toBe("2 min"); // 36.5 points an hour after the jump to 99
  // A run-out at the very moment of the reset is none before it, and nothing is claimed after it.
  const tie = lab("5h", { resets_at: iso(now + 35 * H) });
  expect(tie.st.poolEmpty).toEqual({ value: "None before reset", sub: "at the last 3 h pace" });
});

test("a five-hour window without a reset time is drawn no further than its own length", () => {
  const five = lab("5h", { resets_at: null });
  expect(left(five.chart.remaining.proj)).toEqual([[0, 70], [5, 60]]);
  expect(five.st.poolEmpty.value).toBe("None before reset");
  expect(lab("300m", { resets_at: null }).chart.remaining.proj.at(-1).t).toBe(now + 5 * H);
  // A window with no length in its name keeps the open line it had.
  expect(lab("monthly", { resets_at: null }).st.poolEmpty.value).toBe("35 h");
});

test("windows in days repeat as before", () => {
  const week = lab("7d");
  expect(left(week.chart.remaining.proj)).toEqual([[0, 70], [1, 68], [1, 100], [51, 0], [168, 0]]);
  expect(week.st.poolEmpty).toEqual({ value: "None before reset", sub: "projected run-out after the next reset, at the last 3 h pace" });
  expect(lab("7d", { resets_at: null }).st.poolEmpty.value).toBe("35 h");
});

test("the projection draws every reset of a span, however many, and always ends", () => {
  const p = TL.projection({ t: now, v: 0 }, 1, now + D, now + 14 * D, D);
  expect(p.resets).toHaveLength(13);
  expect(p.pts.at(-1)).toEqual({ t: now + 14 * D, v: 24 });
  for (const period of [0, -D, NaN]) {
    const one = TL.projection({ t: now, v: 0 }, 1, now + D, now + 14 * D, period);
    expect([one.resets.length, one.pts.at(-1)]).toEqual([1, { t: now + D, v: 0 }]);
  }
  expect(TL.projection({ t: now, v: 0 }, 1, now - D, now + 2 * D).pts.at(-1).t).toBe(now + 2 * D); // a reset already past
});

// ---------- 3 and 4. equal readings after the binding window's reset ----------
test("a tie after a reset goes to the later known reset on the card and in /api/usage; a missing one comes last", () => {
  const w = (id: string, pct: number, resets_at: string | null) => ({ id, kind: "monthly", window: "30d", pct, resets_at });
  const total = w("totalPercentUsed", 90, iso(now - 1000)), undated = w("apiPercentUsed", 25, null);
  const dated = w("autoPercentUsed", 25, iso(now + H)), later = w("autoPercentUsed", 25, iso(now + 2 * H));
  const both = (windows: any[]) => {
    const cursor = { ...total, name: "Grok Build", observed_at: iso(now - 30_000), stale: false, windows };
    const card = TL.vendorLab("cursor", "Grok Build", { vendors: { cursor } }, rng);
    const api = usageSummary({ now, accounts: null, burn: null, resets: () => undefined, routing: null, hand: null, vendors: { cursor } } as any)
      .labs.find((l) => l.name === "Grok Build")!;
    const at = (t: string | null) => t === null ? null : (Date.parse(t) - now) / H;
    return { card: Number.isFinite(card.reset) ? (card.reset - now) / H : null, stat: card.st.nextReset.value !== "Unknown",
      tile: at(TL.boundLimit(card, TL.vendorLimits(card, cursor, now))?.m.reset_at ?? null),
      api: at(api.resets_at), server: at(bindingWindow(windows, now)!.resets_at) };
  };
  for (const windows of [[total, undated, dated], [total, dated, undated]])
    expect(both(windows)).toEqual({ card: 1, stat: true, tile: 1, api: 1, server: 1 });
  expect(both([total, dated, { ...later, id: "apiPercentUsed" }])).toEqual({ card: 2, stat: true, tile: 2, api: 2, server: 2 });
  // Undated windows stay eligible: alone, or tighter than a dated one, they still bind.
  expect(both([total, undated])).toEqual({ card: null, stat: false, tile: null, api: null, server: null });
  expect(both([total, { ...undated, pct: 40 }, dated])).toEqual({ card: null, stat: false, tile: null, api: null, server: null });
});
