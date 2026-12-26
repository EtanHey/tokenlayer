import { expect, test } from "bun:test";
import { createHandler } from "../../src/dashboard/server";
import { labelHash } from "../../src/lib/hash";
import { H } from "../../src/limits/project";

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
  expect(await (await get()).json()).toEqual(saved);
});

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
