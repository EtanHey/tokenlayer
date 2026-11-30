// W1: the page's own arithmetic (src/dashboard/overview.js), run in a vm with no DOM: the Claude pool, reset steps,
// projections, runway, drain and the stale words on the other labs.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const context: any = createContext({ Intl, Date, Math, Number, String, Object, Array, Set, Map, JSON, isFinite });
runInContext(readFileSync("src/dashboard/overview.js", "utf8"), context);
const TL = context.TL;
const H = 3_600_000, D = 24 * H;
const now = Math.floor(Date.now() / H) * H; // on the hour, so the spans below are whole
const iso = (t: number) => new Date(t).toISOString();

function account(label: string, credential: string, used: number, resetIn: number, role = "other") {
  const m = { state: "fresh", pct: used, status: "allowed", reset_at: iso(now + resetIn), observed_at: iso(now), age_s: 0, words: "Read just now" };
  return { label, credential, role, priority: 50, weekly: m, fable: { ...m, pct: null, state: "none" }, read_at: iso(now), stale: false };
}
const burnOf = (per: number | null, nextPct: number | null) => ({ weekly: { per_hour: per, run_out: null, next_reset: { pct: nextPct, projected: per !== null },
  outlook: { kind: "unknown" }, pace_24h: { per_hour: per === null ? null : per / 2 } } });

test("the pool adds both accounts out of 200%, and is empty only when both are", () => {
  const T1 = now + 7 * D;
  const a = account("heyman.net", "a", 80, 5 * D, "fable"), b = account("etanface", "b", 14, 6 * D);
  const models = [TL.accountModel(a, burnOf(1, 100), [], T1), TL.accountModel(b, burnOf(2, 100), [], T1)];
  const pool = TL.poolModel(models, now, T1);
  expect(pool.cap).toBe(200);
  expect(pool.used).toBe(94); // 106% of 200% left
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
  expect(st.poolEmpty.value).toStartWith("Not by ");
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
  expect(v.vendors.antigravity).toMatchObject({ name: "Gemini (Antigravity)", stale: true, stale_reason: "No usage reading available" });
  expect(v.vendors.cursor.stale_reason).toBe("Reading 3 h old");
  expect(v.vendors.kiro).toMatchObject({ stale: true, stale_reason: "Not in the M4's usage file" });
  expect(Object.keys(v.vendors)).toEqual(["codex", "cursor", "antigravity", "kiro"]); // /api/vendors' documented keys
});
