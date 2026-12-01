// R-247-taste #1 and #2: the Routing page's suggestion and the line under the On/Off chip.
// The hub refreshes an account's reading only when that account serves a request, so with the split on and Fable idle
// the Fable account's reading ages while nothing is wrong. Such a HELD reading (#245) is not stale: the page must not
// tell him to turn the split off because of it. A reading that IS out of date is said as a fact, never an instruction.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { createHandler } from "../../src/dashboard/server";
import { fakeHub } from "../fable/fixtures";
import { labelHash } from "../../src/lib/hash";

const ctx: any = createContext({ Intl, Date, Math, Number, String, Array, Set, Map, JSON, Object, isNaN });
runInContext(readFileSync("src/dashboard/routing.js", "utf8"), ctx);
const RT = ctx.RT;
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
const accountsFor = (accounts: any[]) => accounts.map((a) => ({ ...a, email: a.email }));
const words = (s: any) => s && s.lead + s.strong + s.tail;

test("Fable idle 30 min with no Fable request since: the reading is held, and the page does not suggest turning it off", async () => {
  const { rec, accounts, asked } = await read(30, { weekly: 0, fable: 0 });
  expect(asked.length).toBeGreaterThan(0); // the count was asked, bounded to the old reading only
  expect(asked[0]).toContain(labelHash("a"));
  expect(asked[0]).not.toContain(labelHash("b"));
  expect(rec.arrangement.keepOff).toBe(false);
  const a = accounts.find((x: any) => x.email === "a");
  expect([a.weekly.stale, a.weekly.held, a.fable.stale, a.fable.held]).toEqual([false, true, false, true]);
  const s = RT.suggestion(rec.arrangement, accountsFor(accounts), true, "a", (e: string) => e);
  expect(words(s)).not.toMatch(/turn it off|out of date/);
  expect(words(s)).toMatch(/^Suggested: keep Fable on a\. |^Suggested: move Fable to b\. /);
});

test("requests went through since an old reading and no new reading came: 'may be out of date', not an instruction", async () => {
  const { rec, accounts } = await read(30, { weekly: 4, fable: 3 });
  expect(rec.arrangement).toMatchObject({ keepOff: true, account: "a", why: "stale" });
  const a = accounts.find((x: any) => x.email === "a");
  expect([a.weekly.stale, a.fable.stale]).toEqual([true, true]);
  for (const on of [true, false]) {
    const s = RT.suggestion(rec.arrangement, accountsFor(accounts), on, "a", (e: string) => e);
    expect(words(s)).not.toMatch(/Suggested|turn it|keep it/);
    // The read time is in the visible line, with its day: never a numeric day/month that reads both ways.
    expect(words(s)).toBe("a's reading may be out of date: read " + RT.readWhen(Date.parse(a.weekly.observed_at)) +
      ", and it has served requests since.");
    expect(RT.readWhen(Date.parse(a.weekly.observed_at))).toMatch(/^\w{3} \d{1,2} \w{3} \d\d:\d\d$/);
  }
});

test("a failed request count proves nothing: the old reading stays stale (and is still said without an instruction)", async () => {
  const { rec, accounts } = await read(30, "fails");
  expect(rec.arrangement.why).toBe("stale");
  expect(accounts.find((x: any) => x.email === "a").fable.held).toBeUndefined();
});

test("a fresh reading asks ClickHouse nothing; real reasons keep their instruction", async () => {
  const { rec, asked } = await read(1, { weekly: 0, fable: 0 });
  expect(asked).toEqual([]);
  expect(rec.arrangement.keepOff).toBe(false);
  const label = (e: string) => e;
  const acct = [{ email: "a", weekly: { stale: false }, fable: { stale: false } }];
  expect(words(RT.suggestion({ keepOff: true, account: "a", why: "room", reason: "" }, acct, true, "a", label)))
    .toBe("Suggested: turn it off. Both accounts need weekly and Fable room to split.");
  expect(words(RT.suggestion({ keepOff: true, account: "a", why: "inactive", reason: "" }, acct, false, "a", label)))
    .toBe("Suggested: keep it off. a isn't active on the hub.");
  expect(words(RT.suggestion({ keepOff: true, account: "a", why: "stale", reason: "" },
    [{ email: "a", weekly: { stale: true, utilization: null, observed_at: null }, fable: { stale: false } }], true, "a", label)))
    .toBe("No reading for a yet; it appears when the account next serves a request.");
  expect(RT.suggestion(null, acct, true, "a", label)).toBe(null);
});
