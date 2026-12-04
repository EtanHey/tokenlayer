// #300 review F1 through the real GET handler: a held hub meter whose reset differs from its recorded history's reset
// gets no rough line (it would otherwise run through the real, earlier reset). Synthetic hub and rows only.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHandler } from "../../src/dashboard/server";
import { labelHash } from "../../src/lib/hash";
import { fakeHub, state } from "../fable/fixtures";

const H = 3_600_000, now = Math.floor(Date.now() / H) * H, A = labelHash("a");
const dir = mkdtempSync(tmpdir() + "/tl-held-api-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function weekly(hubReset: number, historyReset: number) {
  writeFileSync(dir + "/state.json", JSON.stringify(state()));
  const hub = fakeHub();
  const rows = [[5, 10], [2, 20]].map(([h, pct]) => ({ credential: A, meter: "weekly", at: now - h! * H, available: now - h! * H,
    u: pct! / 100, reset: String(historyReset / 1000) }));
  for (const c of hub.obs) {
    c.quota!.observed_at = new Date(now - 2 * H).toISOString();
    Object.assign(c.quota!.signals!, { "Anthropic-Ratelimit-Unified-7d-Utilization": "0.2", "Anthropic-Ratelimit-Unified-7d-Reset": String(hubReset / 1000) });
  }
  const handler = createHandler({ logins: ["fixture"], origin: "https://fixture.test", secret: "synthetic", hub: hub as any,
    path: dir + "/state.json", events: dir + "/events.jsonl", forecastScores: () => ({ scores: null, last: null }) as any,
    m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
    ch: { queryJSON: async (sql: string) => sql.includes(" AS available") ? rows : sql.includes("AS now") ? [{ now }] : [] } as any });
  const body: any = await (await handler(new Request("https://fixture.test/api/overview", { headers: { "Tailscale-User-Login": "fixture" } }))).json();
  return { meter: body.accounts.find((x: any) => x.credential === A).weekly, f: body.forecast.accounts.find((x: any) => x.credential === A).weekly };
}

test("held at the same reset: a rough line that stops no later than that reset", async () => {
  const { meter, f } = await weekly(now + 120 * H, now + 120 * H);
  expect(meter.state).toBe("held");
  expect(f.rough.anchor).toBe("held");
  expect(f.rough.stop.at).toBeLessThanOrEqual(now + 120 * H);
});

test("held at a different reset: no rough line, so none runs through the hub's earlier reset", async () => {
  const { meter, f } = await weekly(now + H, now + 120 * H);
  expect(meter.state).toBe("held");
  expect(f.rough).toMatchObject({ points: null, cause: "stale" });
});
