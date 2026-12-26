// The overview's forecasts agree with the readings beside them (s14 findings 4, 5 and 7), on the page's own functions
// (src/dashboard/overview.js in a vm with no DOM) and invented readings: a used-up account is empty now, a line ends at a
// reset nothing is known after, and a window without a reset time never wins a tie from one that has it.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { overviewSource } from "../../src/dashboard/overview-source";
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
  // The server calls an account Claude refuses used up below 100% too (overview.ts outlook), and so does First empty.
  expect(TL.runway(weekly({ pct: 97, status: "rejected" }), pace(0), now).value).toBe("Empty now");
  expect(TL.runway(weekly({ pct: 99.9 }), pace(null), now).value).toBe("Pace unknown"); // nearly used up is not used up
});

test("only current evidence says empty now: stale, inferred, unread and past-reset meters stay as they were", () => {
  expect(TL.runway(weekly({ state: "stale" }), pace(2), now).value).toBe("24 h");
  expect(TL.runway(weekly({ state: "stale" }), pace(null), now).value).toBe("Pace unknown");
  expect(TL.runway(weekly({ state: "inferred-full", pct: 0 }), pace(null), now).value).toBe("100% left · inferred");
  expect(TL.runway(weekly({ state: "none", pct: null }), pace(2), now).value).toBe("Unknown");
  expect(TL.runway(weekly({ reset_at: iso(now - 1000) }), pace(null), now).value).toBe("Pace unknown");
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
