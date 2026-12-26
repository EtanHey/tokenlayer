import { expect, test } from "bun:test";
import { createHandler } from "../../src/dashboard/server";
import { labelHash } from "../../src/lib/hash";
import { H } from "../../src/limits/project";

test("failed warmup retries on the first request, with Grok allowances and the All models block", async () => {
  let calls = 0;
  const reset = Date.now()+H, credential = labelHash("fixture-index");
  const handler = createHandler({
    logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state", warmLimits: true,
    hub: { observations: async () => [{ id: "fixture-id", auth_index: "fixture-index" }] } as any,
    vendorSnapshot: async () => ({ vendors: { cursor: { windows: [
      { id: "apiPercentUsed", pct: 65, resets_at: new Date(reset).toISOString() }
    ] } } }) as any,
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      if (++calls <= 3) throw Error("warmup failed");
      return (sql.includes("proxy_usage") ? ["weekly","fable"].map((meter,i) =>
        ({ credential, meter, at: Date.now()-H, reset: reset+i*H, u: i ? .25 : 1 })) : []) as T[];
    } }
  });
  await Bun.sleep(2);
  const response = await handler(new Request("https://example.test/api/limits", { headers: { "Tailscale-User-Login": "viewer" } }));
  const { cards } = await response.json() as any;
  expect(calls).toBe(6);
  expect(cards[2].extra).toEqual([{ label: "Other models", left: 35, reset }]);
  expect(cards[0].limits[1].each[0].blocked_by).toBe("all");
  expect(cards[0].limits[1].future.slice(0,3).map((p: number[]) => p[1])).toEqual([0,0,75]);
});

test("limits serves the kept answer during a hung refresh and after failure", async () => {
  let calls = 0, hang = false;
  const pending = Promise.withResolvers<void>();
  const handler = createHandler({
    logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
    hub: { observations: async () => [] } as any,
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      calls++;
      expect(sql).toContain("max_threads=2");
      if (hang) await pending.promise;
      return (sql.includes("vendor_usage") ? [
        { vendor: "codex", window: "7d", at: Date.now()-10000, pct: 34, reset: Date.now()+3600000 }
      ] : []) as T[];
    } }
  });
  const get = (refresh = false) => handler(new Request("https://example.test/api/limits", {
    headers: { "Tailscale-User-Login": "viewer", "X-Tokenlayer-Refresh": refresh ? "1" : "0" }
  }));
  const first = await get();
  expect(first.status).toBe(200);
  const saved = await first.json() as any;
  expect(saved.cards[1].limits[0].left).toBe(66);
  expect(saved.cards[0].limits[0].left).toBeNull();
  const initial = calls;
  hang = true;
  expect(await (await get()).json()).toEqual(saved);
  expect(calls).toBe(initial);
  expect(await (await get(true)).json()).toEqual(saved);
  const running = calls;
  expect(running).toBeGreaterThan(initial);
  expect(await (await get(true)).json()).toEqual(saved);
  expect(calls).toBe(running);
  pending.reject(new Error("fixture unavailable"));
  await Bun.sleep(1);
  const stale = await (await get()).json() as any;
  expect(stale.at).toBe(saved.at);
  expect(stale.cards[1].limits).toEqual(saved.cards[1].limits);
  expect(stale.cards[1].stale_since).toBeNumber();
});

for (const failed of ["hub","proxy_usage","vendor_usage","session_events"]) {
  test("keeps just the affected cards on loss of " + failed, async () => {
    let down = false, calls = 0;
    const credential = labelHash("index");
    const handler = createHandler({
      logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
      warmLimits: true,
      hub: { observations: async () => {
        if (down && failed === "hub") throw Error("offline");
        return [{ id: "fixture", auth_index: "index" }];
      } } as any,
      ch: { async queryJSON<T>(sql: string): Promise<T[]> {
        calls++;
        if (down && sql.includes(failed)) throw Error("offline");
        const sample = { at: Date.now()-100, reset: Date.now()+H, pct: down ? 60 : 40 };
        return (sql.includes("proxy_usage") ? [{ ...sample, credential, meter: "weekly", u: down ? .6 : .4 }] :
          sql.includes("vendor_usage") ? ["codex","cursor","antigravity-gemini-weekly"].map(vendor => ({ ...sample, vendor })) :
          [sample]) as T[];
      } }
    });
    const get = async (refresh = false) => (await handler(new Request("https://example.test/api/limits", {
      headers: { "Tailscale-User-Login": "viewer", "X-Tokenlayer-Refresh": refresh ? "1" : "0" }
    }))).json() as Promise<any>;
    await Bun.sleep(2);
    expect(calls).toBe(3);
    const before = await get();
    down = true;
    await get(true);
    await Bun.sleep(2);
    const after = await get();
    for (const [i,card] of after.cards.entries()) {
      const stale = failed === "vendor_usage" ? i > 0 : failed !== "session_events" && i === 0;
      expect(card.stale_since !== null).toBe(stale);
      if (stale) expect(card.limits).toEqual(before.cards[i].limits);
      else expect(card.limits[0].left).toBe(40);
    }
  });
}

test("closed hours survive refresh, Fable has its own reading, one failed source leaves other cards intact", async () => {
  const now = Date.now(), start = Math.floor(now / H) * H, queries: string[] = [];
  const credential = labelHash("fixture-index");
  const handler = createHandler({
    logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
    hub: { observations: async () => [{ id: "fixture-id", auth_index: "fixture-index" }] } as any,
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      queries.push(sql);
      if (sql.includes("vendor_usage")) throw Error("fixture");
      if (!sql.includes("proxy_usage") || queries.length > 3) return [];
      return ["weekly","fable"].map((meter,i) => ({
        credential, meter, at: start-H, reset: start+5*H, u: i ? .25 : .5
      })) as T[];
    } }
  });
  const get = async (refresh = false) => (await handler(new Request("https://example.test/api/limits", {
    headers: { "Tailscale-User-Login": "viewer", "X-Tokenlayer-Refresh": refresh ? "1" : "0" }
  }))).json() as Promise<any>;
  const first = await get();
  expect(JSON.stringify(first)).not.toContain("fixture-");
  expect(first.cards[0].limits[0].each[0].account).toBe(credential);
  expect(first.cards[2].limits[0].left).toBeNull();
  await get(true);
  await Bun.sleep(1);
  const refreshed = await get();
  expect(queries).toHaveLength(6);
  expect(queries[3]).toContain("fromUnixTimestamp64Milli(" + start + ")");
  expect(refreshed.cards[0].limits.map((l: any) => l.left)).toEqual([50,75]);
});

function fixture() {
  const start = Date.now(), credential = labelHash("test");
  let phase = 0;
  const handler = createHandler({
    logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
    events: ".local/no-limits-events",
    hub: { observations: async () => [{ id: "a", auth_index: "test" }] } as any,
    vendorSnapshot: async () => {
      if (phase === 2) return new Promise<never>(() => {});
      if (phase) return { error: "offline" };
      return { vendors: { cursor: { windows: [{ id: "apiPercentUsed", pct: 55 }] } } } as any;
    },
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      if (sql.includes("session_events")) {
        if (phase) throw Error("offline");
        return [{ at: start-H, pct: 50 }] as T[];
      }
      if (sql.includes("vendor_usage")) return [{ vendor: "codex", at: start-2*H, reset: start+H, pct: 20 },
        ...(phase ? [{ vendor: "codex", at: start-100, reset: start+H, pct: 40 }] : [])] as T[];
      const from = Number(sql.match(/ts >= fromUnixTimestamp64Milli\((\d+)/)?.[1]);
      return [{ credential, meter: "weekly", u: 1, at: start-190*H, reset: start-48*H }]
        .filter(r => r.at >= from) as T[];
    } }
  });
  return async (next = 0) => {
    phase = next;
    const res = await handler(new Request("https://example.test/api/limits", {
      headers: { "Tailscale-User-Login": "viewer", "X-Tokenlayer-Refresh": next ? "1" : "0" }
    }));
    return (await res.json() as any).cards;
  };
}
test("a silent Claude account has a pre-week anchor and refill in view", async () => {
  const weekly = (await fixture()())[0].limits[0];
  expect(weekly.left).toBe(100);
  expect(weekly.past_resets[0].gain).toBe(100);
});
test("fresh vendor readings join kept sessions during an outage", async () => {
  const read = fixture();
  const before = (await read())[1].limits[0];
  await read(1);
  await Bun.sleep(5);
  const after = (await read())[1].limits[0];
  expect(after.read_at).toBeGreaterThan(before.read_at);
  expect(after.left).toBe(50);
});
for (const phase of [1,2]) test("Grok keeps extras on snapshot " + (phase === 1 ? "error" : "timeout"), async () => {
  const read = fixture(), old = (await read())[2];
  await read(phase);
  await Bun.sleep(phase === 1 ? 5 : 750);
  const current = (await read())[2];
  expect(current.extra).toEqual(old.extra);
  expect(current.stale_since).toBeNumber();
});
