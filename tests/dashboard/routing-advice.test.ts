// R-247-taste #1: held and stale readings, as the server says them. The hub refreshes an account's reading only when that
// account serves a request, so with Fable idle the Fable account's reading ages while nothing is wrong. Such a HELD
// reading (#245) is not stale. V10 removed the page's "Suggested: …" line (the page has no controls), so these tests keep
// only what the server says: the recommendation, the held/stale flags, and the bounded ClickHouse count behind them.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandler } from "../../src/dashboard/server";
import { fakeHub } from "../fable/fixtures";
import { labelHash } from "../../src/lib/hash";

const MIN = 60_000;
const dir = mkdtempSync(join(tmpdir(), "routing-advice-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

/** A hub whose account "a" (the Fable account) was last read `ageMin` ago; "b" was read just now. */
function hubWith(ageMin: number) {
  const hub = fakeHub();
  const reset = String(Math.floor((Date.now() + 3 * 24 * 3600_000) / 1000)); // epoch seconds, as the hub's header says
  for (const c of hub.obs) {
    const age = c.id === "a" ? ageMin * MIN : 0;
    const q = structuredClone(c.quota) as any;
    q.observed_at = new Date(Date.now() - age).toISOString();
    q.signals["Anthropic-Ratelimit-Unified-7d-Reset"] = reset;
    q.signals["Anthropic-Ratelimit-Unified-7d_oi-Reset"] = reset;
    (c as any).quota = q;
    (c as any).model_quotas = { "claude-fable-5-2": q };
  }
  return hub;
}
/** /api/recommendation and /api/accounts, with ClickHouse saying how many requests went to "a" since its reading. */
async function read(ageMin: number, since: { weekly: number; fable: number } | "fails") {
  const asked: string[] = [];
  const handler = createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "s", hub: hubWith(ageMin) as any,
    path: join(dir, `state-${++n}.json`), t3Threads: () => null,
    ch: { queryJSON: async (sql: string) => {
      if (!sql.includes("weekly_requests")) return [] as any;
      asked.push(sql);
      if (since === "fails") throw Error("ClickHouse down");
      return [{ credential: labelHash("a"), weekly_requests: since.weekly, fable_requests: since.fable }] as any;
    } } });
  const get = async (p: string) =>
    (await handler(new Request("https://dash.test/api/" + p, { headers: { "Tailscale-User-Login": "owner" } }))).json();
  return { rec: await get("recommendation"), accounts: await get("accounts"), asked };
}

test("Fable idle 30 min with no Fable request since: the reading is held, not stale, and the hub is not told to keep off", async () => {
  const { rec, accounts, asked } = await read(30, { weekly: 0, fable: 0 });
  expect(asked.length).toBeGreaterThan(0); // the count was asked, bounded to the old reading only
  expect(asked[0]).toContain(labelHash("a"));
  expect(asked[0]).not.toContain(labelHash("b"));
  expect(rec.arrangement.keepOff).toBe(false);
  const a = accounts.find((x: any) => x.email === "a");
  expect([a.weekly.stale, a.weekly.held, a.fable.stale, a.fable.held]).toEqual([false, true, false, true]);
});

test("requests went through since an old reading and no new reading came: the reading is stale", async () => {
  const { rec, accounts } = await read(30, { weekly: 4, fable: 3 });
  expect(rec.arrangement).toMatchObject({ keepOff: true, account: "a", why: "stale" });
  const a = accounts.find((x: any) => x.email === "a");
  expect([a.weekly.stale, a.fable.stale]).toEqual([true, true]);
});

test("a failed request count proves nothing: the old reading stays stale", async () => {
  const { rec, accounts } = await read(30, "fails");
  expect(rec.arrangement.why).toBe("stale");
  expect(accounts.find((x: any) => x.email === "a").fable.held).toBeUndefined();
});

test("a fresh reading asks ClickHouse nothing", async () => {
  const { rec, asked } = await read(1, { weekly: 0, fable: 0 });
  expect(asked).toEqual([]);
  expect(rec.arrangement.keepOff).toBe(false);
});
