import { afterAll, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fakeHub, state } from "../fable/fixtures";
import { createHandler } from "../../src/dashboard/server";
import { agentsSpanSQL, clockSQL, spendSpanSQL } from "../../src/dashboard/overview";
import { spendMetaSQL } from "../../src/dashboard/spend";

const dir = mkdtempSync(tmpdir() + "/dash-sections-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const path = dir + "/state.json";
writeFileSync(path, JSON.stringify(state()));
const now = Date.UTC(new Date().getUTCFullYear(), 4, 14, 12), today = new Date(now).toISOString().slice(0, 10);

function fixture() {
  const calls = { store: 0, hub: 0, scores: 0 };
  const source = { clock: true, fail: false };
  const hub = fakeHub();
  hub.obs.length = 0;
  const handle = createHandler({ path, events: dir + "/events.jsonl", logins: ["one", "two"],
    origin: "https://dash.test", secret: "s", t3Threads: () => null,
    hub: { ...hub, observations: async () => { calls.hub++; return hub.obs; } } as any,
    forecastScores: () => { calls.scores++; return { scores: null, last: null }; },
    ch: { queryJSON: async (sql: string): Promise<any> => {
      calls.store++;
      if (source.fail) throw new Error("private");
      if (sql === clockSQL) return source.clock ? [{ now }] : [];
      if (sql === spendMetaSQL) return [{ today, now: source.clock ? now : null, updated: now, first_day: today }];
      if (sql.includes("usage_daily FINAL")) return [{ period: today, project: "sample", client: "codex",
        model: "sample", input: 17, messages: 1 }];
      if (sql === spendSpanSQL("week") || sql === spendSpanSQL("30d"))
        return [{ project: "sample", requests: 1, tokens: 17, fable_tokens: 0, newest: now }];
      if (sql === agentsSpanSQL("7d")) return [{ machine: "m4", hour: now / 1000, agents: 2 }];
      return [];
    } },
  });
  const get = (url: string, login = "one", force = false) => handle(new Request("https://dash.test/api/" + url,
    { headers: { "Tailscale-User-Login": login, "X-Tokenlayer-Refresh": force ? "1" : "0" } }));
  return { get, calls, source };
}

const cases = [
  ["overview?agents=7d", "agents", 4],
  ["overview?spend=week", "spend", 2],
  ["spend?span=week", "spend", 2],
] as const;

for (const [url, section, count] of cases) {
  const part = url + "&section=" + section;
  test(part + " reads only its own data in either order", async () => {
    const a = fixture(), b = fixture();
    const full = await (await a.get(url)).text();
    const small = await (await b.get(part)).text();
    expect(a.calls.store).toBe(url.startsWith("overview") ? 9 : 2);
    expect(Buffer.byteLength(small)).toBeLessThan(Buffer.byteLength(full));
    expect(b.calls).toEqual({ store: count, hub: 0, scores: 0 });
    expect(await (await a.get(part)).text()).toBe(small);
    expect(await (await b.get(url)).text()).toBe(full);
    const data = JSON.parse(full);
    if (url.startsWith("overview")) {
      expect(small).toBe(JSON.stringify({ as_of: data.as_of, [section]: data[section] }));
    } else {
      const expected = JSON.parse(full, (key, value) =>
        ["apps", "families", "updated_at", "messages", "reasoning", "ran_as", "ran_as_source"].includes(key) ? undefined : value);
      expect(JSON.parse(small)).toEqual(expected);
    }
  });

  test(part + " serves a refreshing copy at 20 seconds and waits at 40", async () => {
    try {
      setSystemTime(now);
      const warm = fixture(), old = fixture();
      await warm.get(part);
      await old.get(part);
      setSystemTime(now + 19_999);
      expect((await warm.get(part)).headers.get("X-Tokenlayer-Data-Stale")).toBeNull();
      expect(warm.calls.store).toBe(count);
      setSystemTime(now + 20_000);
      const copy = await warm.get(part);
      expect(copy.headers.get("X-Tokenlayer-Data-Stale")).toBe("refreshing");
      expect(copy.headers.get("X-Tokenlayer-Data-Age")).toBe("20000");
      setSystemTime(now + 40_000);
      const fresh = await old.get(part);
      expect(fresh.headers.get("X-Tokenlayer-Data-Stale")).toBeNull();
      expect(fresh.headers.get("X-Tokenlayer-Data-Age")).toBe("0");
      expect(old.calls.store).toBe(2 * count);
    } finally { setSystemTime(); }
  });

  test(part + " shares concurrent reads and separates logins and spans", async () => {
    const { get, calls } = fixture();
    const [first, second] = await Promise.all([get(part), get(part)]);
    expect(await second.text()).toBe(await first.text());
    expect(first.headers.get("X-Tokenlayer-Data-Age")).not.toBeNull();
    await get(part);
    expect(calls.store).toBe(count);
    await get(part, "two");
    expect(calls.store).toBe(2 * count);
    const other = await (await get(part.replace(/7d|week/, "30d"))).json();
    expect((other[section] ?? other).span).toBe("30d");
    expect(calls.store).toBe(3 * count);
  });

  test(part + " rejects missing time, retries cold and keeps the last good read on forced failure", async () => {
    const { get, source } = fixture();
    source.clock = false;
    expect((await get(part)).status).toBe(503);
    source.clock = true;
    source.fail = true;
    expect((await get(part)).status).toBe(503);
    source.fail = false;
    const good = await get(part);
    expect(good.status).toBe(200);
    source.fail = true;
    const late = await get(part, "one", true);
    expect(late.headers.get("X-Tokenlayer-Data-Stale")).toBe("refresh-failed");
    expect(await late.text()).toBe(await good.text());
  });
}

test("invalid or conflicting sections fail before a read", async () => {
  const { get, calls } = fixture();
  for (const url of ["overview?agents=7d&section=spend", "overview?spend=week&section=agents",
    "overview?section=other", "overview?section=agents&section=spend", "spend?span=week&section=agents",
    "overview?section=spend&span=week", "spend?section=spend&agents=7d"])
    expect((await get(url)).status).toBe(400);
  expect(calls.store).toBe(0);
});
