import { expect, test } from "bun:test";
import { mkdirSync, unlinkSync } from "node:fs";
import { createHandler } from "../../src/dashboard/server";
import { H } from "../../src/limits/project";
import { labelHash } from "../../src/lib/hash";

const now = Date.now(), at = (h: number) => now + h * H;
const session = (h: number, left: number) => ({ at: at(h), pct: 100-left });
const vendor = (h: number, left: number, reset: number) =>
  ({ ...session(h,left), vendor: "codex", window: "7d", reset: at(reset) });

async function cards(vendors: unknown[], sessions: unknown[], state = {}) {
  mkdirSync(".local", { recursive: true });
  const path = ".local/early-reset-" + crypto.randomUUID();
  await Bun.write(path, JSON.stringify(state));
  try {
    const observations = ["a","b"].map((id,i) => ({
      id, auth_index: id, quota: { observed_at: new Date(at(i ? -1 : -26)).toISOString(),
        signals: { "anthropic-ratelimit-unified-7d-utilization": i ? "0.58" : "1",
          "anthropic-ratelimit-unified-7d-reset": String(at(100)/1000),
          "anthropic-ratelimit-unified-7d-status": i ? "allowed" : "rejected" } }
    }));
    const handler = createHandler({
      logins: ["viewer"], origin: "https://example.test", secret: "fixture", path,
      hub: { observations: async () => observations } as any,
      ch: { async queryJSON<T>(sql: string) {
        return (sql.includes("vendor_usage") ? vendors : sql.includes("session_events") ? sessions :
          [{ credential: labelHash("b"), at: at(-24), u: .12, meter: "weekly", reset: at(100) }]) as T[];
      } }
    });
    const response = await handler(new Request("https://example.test/api/limits",
      { headers: { "Tailscale-User-Login": "viewer" } }));
    expect(response.status).toBe(200);
    return (await response.json() as any).cards;
  } finally { unlinkSync(path); }
}

test("newer controller reading restores Claude capacity and records the rise once", async () => {
  const observedAt = now - 120_000;
  const weekly = { utilization: .02, observedAt, reset: at(100), source: "usage" };
  const state = { recovery: { a: { index: "a", meters: { weekly } }, b: { index: "other", meters: { weekly } } } };
  const result = (await cards([],[],state))[0].limits[0];
  expect(result.left).toBe(140);
  expect(result.each.map((r: any) => Math.round(r.left))).toEqual([98,42]);
  expect(result.past.at(-1).pts.at(-1)).toEqual([observedAt,140]);
  expect(result.past_resets).toEqual([{ account: labelHash("a"), t: observedAt, gain: 100, used_saved: false }]);
  expect(result.burn.per_h * result.burn.basis_h).toBeCloseTo(48);
});

test("a four-day reset shift restores 30 points and starts a fresh burn baseline", async () => {
  const rows = [vendor(-24,72,60),vendor(-13,70,60),vendor(-12,100,156),vendor(0,70,156)];
  const result = (await cards(rows,[]))[1].limits[0];
  expect(result.burn.per_h).toBeCloseTo(32/24);
  expect((result.empty_at-now)/H).toBeCloseTo(52.5);
  expect(result.past_resets.map((r: any) => r.gain)).toEqual([30]);
});

test("two sessions can establish a new cycle but cannot supply its deadline", async () => {
  const rows = [vendor(-24,31,60),vendor(-6,3,60)];
  const sessions = [session(-5,100),session(-4,95),session(-3,85),session(0,75)];
  const result = (await cards(rows,sessions))[1].limits[0];
  const confirmed = (await cards([...rows,vendor(-5,100,156)],sessions))[1].limits[0];
  expect(result.left).toBe(75);
  expect(result.burn.per_h).toBeCloseTo(confirmed.burn.per_h);
  expect(result.each[0].reset).toBeNull();
  expect(result.empty_at).toBeNull();
  expect(result.future).toHaveLength(1);
  expect((confirmed.empty_at-now)/H).toBeCloseTo(75*24/53);
});

test("one late session reading cannot reopen a cycle", async () => {
  const result = (await cards([vendor(-6,3,60)],[session(-5,100),session(-4,2),session(-1,90)]))[1].limits[0];
  expect(result.left).toBe(2);
  expect(result.past_resets).toEqual([]);
});
