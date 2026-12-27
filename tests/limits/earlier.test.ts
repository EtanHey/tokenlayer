// The earlier answer, `GET /api/limits?before=<ms>`: what it refuses, what it asks the store for, and the line it gives.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createHandler } from "../../src/dashboard/server";
import { labelHash } from "../../src/lib/hash";

const H = 3_600_000, DAY = 24 * H, WEEK = 7 * DAY;
const israelHour = (t: number) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", hourCycle: "h23" }).format(t));
/** Three days after Israel's clocks last changed, so that the change lies in the first days asked for. */
const TODAY = (() => { let t = Math.floor(Date.now() / DAY) * DAY; while (israelHour(t) === israelHour(t - DAY)) t -= DAY; return t + 2 * DAY; })(), NOW = TODAY + 15 * H;
type Read = { id: string; at: number; left: number; reset: number };
/** One reading an hour over weeks that each go from 100 to `low` and end at `reset` or whole weeks from it. */
const weeks = (id: string, from: number, to: number, reset: number, low = 30): Read[] => Array.from({ length: Math.ceil((to - from) / H) }, (_, i) => {
  const at = from + i * H, end = reset + Math.ceil((at + 1 - reset) / WEEK) * WEEK;
  return { id, at, left: Math.round(low + (100 - low) * (end - at) / WEEK), reset: end };
});
beforeEach(() => { setSystemTime(NOW); });
afterEach(() => { setSystemTime(); });

/** A dashboard over the readings given. It answers with the rows of the asked time only and notes every question. */
function dashboard(rows: Read[], accounts = ["one"], held: string[] = []) {
  const asked: { table: string; from: number; until: number }[] = [], state = { fail: "" };
  const handler = createHandler({ logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
    hub: { observations: async () => accounts.map((id) => ({ id, auth_index: id, ...held.includes(id) ? { quota_blocked: true } : {} })) } as any,
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      const table = ["proxy_usage", "vendor_usage", "session_events"].find((t) => sql.includes(t))!, claude = table === "proxy_usage";
      if (state.fail && sql.includes(state.fail)) throw Error("offline");
      const own = rows.filter((r) => table !== "session_events" && claude === accounts.includes(r.id)), name = (r: Read) => claude ? labelHash(r.id) : r.id;
      if (/min\((ts|observed_at)\)\) AS at/.test(sql)) {
        asked.push({ table, from: -Infinity, until: Infinity });
        return [...new Set(own.map((r) => r.id))].map((id) => ({ id: name({ id } as Read), at: Math.min(...own.filter((r) => r.id === id).map((r) => r.at)) })) as T[];
      }
      const [from, until] = [...sql.matchAll(/fromUnixTimestamp64Milli\((\d+)\)/g)].map((m) => Number(m[1])) as [number, number];
      asked.push({ table, from, until });
      return own.filter((r) => r.at >= from && r.at < until).map((r) => claude ? { credential: name(r), meter: "weekly", at: r.at, u: (100 - r.left) / 100, reset: r.reset, available: r.at }
        : { vendor: name(r), window: "7d", at: r.at, pct: 100 - r.left, reset: r.reset }) as T[];
    } } });
  const get = (query = "") => handler(new Request("https://example.test/api/limits" + query, { headers: { "Tailscale-User-Login": "viewer" } }));
  const earlier = async (before: number) => { const r = await get("?before=" + before); expect(r.status).toBe(200); return await r.json() as any; };
  const card = (body: any, provider: string) => body.cards.find((c: any) => c.provider === provider).limits[0];
  /** The days asked for since the last call, by table; the first-reading questions as "first". */
  const days = (table: string) => asked.filter((q) => q.table === table).map((q) => q.from === -Infinity ? "first" : [(q.from - TODAY) / DAY, (q.until - TODAY) / DAY]);
  return { get, earlier, card, asked, days, state, forget: () => { asked.length = 0; } };
}
const at = (line: any, t: number) => {
  const pts = line.past.flatMap((s: any) => s.pts), i = pts.findLastIndex((p: number[]) => p[0]! <= t), [a, b] = [pts[i], pts[i + 1]];
  return a && (a[0] === t || b) ? a[0] === t ? a[1] : a[1] + (b[1] - a[1]) * (t - a[0]) / (b[0] - a[0]) : null;
};

test("a time that is no closed day's start is refused, and nothing is read for it", async () => {
  const d = dashboard(weeks("codex", TODAY - 28 * DAY, NOW, TODAY + 2 * DAY));
  for (const query of ["", "abc", "-86400000", "1.5", "1e3", "%20", "0x10", "NaN", String(TODAY - 7 * DAY + 1), String(TODAY - 7 * DAY + H), String(TODAY), String(TODAY + DAY),
    String(TODAY + 700 * DAY), "9".repeat(16), `${TODAY - 7 * DAY}&before=${TODAY - 14 * DAY}`]) {
    const r = await d.get("?before=" + query);
    expect([query, r.status, await r.json()]).toEqual([query, 400, { error: "Invalid before" }]);
  }
  expect(d.asked).toEqual([]);
});

test("the newest edge: a day can be asked for once the day after it is closed, ten minutes past midnight", async () => {
  const d = dashboard(weeks("codex", TODAY - 28 * DAY, NOW, TODAY + 2 * DAY)), before = "?before=" + (TODAY - DAY);
  setSystemTime(TODAY + 10 * 60_000 - 1);
  expect((await d.get(before)).status).toBe(400);
  setSystemTime(TODAY + 10 * 60_000);
  expect((await d.get(before)).status).toBe(200);
});

test("closed days are read once: the same days again ask nothing, a week further back only the days not read yet", async () => {
  const d = dashboard(weeks("codex", TODAY - 60 * DAY, NOW, TODAY + 2 * DAY)), before = TODAY - 2 * DAY;
  await d.get();
  d.forget();
  const first = await d.earlier(before);
  expect(d.days("vendor_usage")).toEqual(["first", [-18, -1]]);
  d.forget();
  expect(await d.earlier(before)).toEqual(first);
  expect(d.asked).toEqual([]);
  await Promise.all([d.earlier(before - 9 * DAY), d.earlier(before - 9 * DAY)]);
  expect(d.days("vendor_usage")).toEqual([[-27, -18]]);
  expect(d.days("proxy_usage")).toEqual([[-27, -18]]);
  // The answer of now is not made of these days, and asks as before.
  d.forget();
  setSystemTime(NOW + 60_000);
  await d.get();
  expect(d.days("vendor_usage").every((q) => q !== "first" && (q[0] as number) > -8)).toBe(true);
});

test("a day that could not be read is not kept as empty: the answer fails, and the next one reads it", async () => {
  const d = dashboard(weeks("codex", TODAY - 60 * DAY, NOW, TODAY + 2 * DAY)), before = TODAY - 2 * DAY;
  await d.get();
  for (const what of ["min(ts)", "ORDER BY vendor, window, at", "session_events"]) {
    d.state.fail = what;
    expect((await d.get("?before=" + before)).status).toBeGreaterThanOrEqual(500);
  }
  d.state.fail = "";
  expect(d.card(await d.earlier(before), "codex").past.length).toBeGreaterThan(0);
});

test("a reset exactly on the edge stands in one stretch only: the later one, which begins with it", async () => {
  const edge = TODAY - 12 * DAY, d = dashboard(weeks("codex", TODAY - 60 * DAY, NOW, edge));
  const [older, newer] = [d.card(await d.earlier(edge), "codex"), d.card(await d.earlier(edge + 9 * DAY), "codex")];
  expect(older.past_resets.map((r: any) => r.t)).toEqual([edge - WEEK]);
  expect(newer.past_resets.map((r: any) => r.t)).toEqual([edge, edge + WEEK]);
  expect(older.past.at(-1).pts.at(-1)[0]).toBe(edge);
  expect(older.past.at(-1).pts.at(-1)[1]).toBeLessThan(35); // the level before the step
  expect(newer.past[0].pts[0][0]).toBe(edge);
  expect(at(newer, edge + H)).toBeGreaterThan(98);
});

test("where an earlier stretch and today's answer both have the days, they say the same", async () => {
  const d = dashboard([...weeks("codex", TODAY - 40 * DAY, NOW, TODAY - 2 * DAY + 5 * H), ...weeks("one", TODAY - 40 * DAY, NOW, TODAY - 3 * DAY + 4 * H, 0)]);
  const today = await (await d.get()).json() as any, past = await d.earlier(TODAY - DAY);
  expect([past.before, past.at]).toEqual([TODAY - DAY, undefined]); // a stretch of its own, not the first answer again
  for (const provider of ["codex", "claude"]) {
    const [a, b] = [d.card(today, provider), d.card(past, provider)];
    let compared = 0;
    for (let t = TODAY - 3 * DAY; t < TODAY - DAY; t += H / 4) if (at(a, t) !== null) { expect(at(b, t)).toBeCloseTo(at(a, t), 1); compared++; }
    expect(compared).toBeGreaterThan(150);
    const shared = (l: any) => l.past_resets.filter((r: any) => r.t > TODAY - 3 * DAY && r.t < TODAY - DAY).map((r: any) => [r.t, Math.round(r.gain)]);
    expect(shared(b)).toEqual(shared(a));
  }
});

test("no line where nothing was read; the oldest day is the first one any provider has", async () => {
  const start = TODAY - 30 * DAY + 5 * H, d = dashboard([...weeks("one", start, NOW, TODAY + DAY), ...weeks("codex", TODAY - 12 * DAY, NOW, TODAY + 2 * DAY)]);
  const near = await d.earlier(TODAY - 7 * DAY), far = await d.earlier(TODAY - 14 * DAY);
  expect([near.oldest, far.oldest]).toEqual([start, start]);
  expect(d.card(near, "codex").past[0].pts[0][0]).toBe(TODAY - 12 * DAY); // from its first reading, not before
  expect(d.card(far, "codex")).toEqual({ id: "weekly", past: [], past_resets: [] });
  expect(d.card(far, "claude").past.length).toBeGreaterThan(0);
  for (const provider of ["grok", "antigravity"]) for (const body of [near, far]) expect(d.card(body, provider).past).toEqual([]);
  // The oldest edge: nothing can lie before it, so no day is asked for. The day it lies on is still read.
  const fresh = dashboard([...weeks("one", start, NOW, TODAY + DAY)]), none = await fresh.earlier(TODAY - 30 * DAY);
  expect(none.cards.flatMap((c: any) => c.limits).every((l: any) => !l.past.length && !l.past_resets.length)).toBe(true);
  expect(fresh.asked.filter((q) => q.from !== -Infinity && q.until < TODAY)).toEqual([]);
  expect(d.card(await d.earlier(TODAY - 29 * DAY), "claude").past[0].pts[0][0]).toBe(start);
});

test("a store without any reading answers with empty lines and no oldest day", async () => {
  const d = dashboard([]), body = await d.earlier(TODAY - 7 * DAY);
  expect(body.oldest).toBeNull();
  expect(body.cards.flatMap((c: any) => c.limits).map((l: any) => l.past)).toEqual(Array(6).fill([]));
});

test("an account that came later lifts the pool's line when it comes, and does not empty the days before", async () => {
  const came = TODAY - 10 * DAY + 6 * H, d = dashboard([...weeks("one", TODAY - 40 * DAY, NOW, TODAY + DAY), ...weeks("two", came, NOW, came + WEEK)], ["one", "two"]);
  const line = d.card(await d.earlier(TODAY - 7 * DAY), "claude");
  expect(at(line, came - 2 * H)).toBeGreaterThan(30);
  expect(at(line, came - 2 * H)).toBeLessThan(100);
  expect(at(line, came + 2 * H) - at(line, came - 2 * H)).toBeGreaterThan(95);
  expect(line.past_resets.some((r: any) => r.t === came)).toBe(false); // it is no reset
});

test("an account that is known but was not read leaves its days open, not at 0", async () => {
  const quiet = [TODAY - 40 * DAY, TODAY - 39 * DAY] as const;
  const d = dashboard([...weeks("one", TODAY - 40 * DAY, NOW, TODAY + DAY), ...weeks("two", quiet[0], quiet[1], TODAY + DAY), ...weeks("two", TODAY - 6 * DAY, NOW, TODAY + DAY)], ["one", "two"]);
  const line = d.card(await d.earlier(TODAY - 9 * DAY), "claude");
  expect(line.past.filter((s: any) => s.kind === "read")).toEqual([]);
  expect(line.past.flatMap((s: any) => s.pts).every((p: number[]) => p[1]! > 0)).toBe(true);
});

test("an account whose reading is withheld now keeps its stored line in the weeks before; its card today stays unknown", async () => {
  const rows = [...weeks("one", TODAY - 40 * DAY, NOW, TODAY + DAY), ...weeks("two", TODAY - 40 * DAY, NOW, TODAY + 3 * DAY)];
  const free = dashboard(rows, ["one", "two"]), pair = dashboard(rows, ["one", "two"], ["one"]), alone = dashboard(rows, ["one"], ["one"]);
  const today = async (d: typeof free) => d.card(await (await d.get()).json(), "claude");
  // The control: the same rows give a level today where the hub does not hold the account.
  expect((await today(free)).left).toBeGreaterThan(0);
  expect((await today(pair)).left).toBeNull();
  expect((await today(alone)).left).toBeNull();
  for (const before of [TODAY - DAY, TODAY - 7 * DAY, TODAY - 21 * DAY]) {
    const line = free.card(await free.earlier(before), "claude");
    expect(line.past.length).toBeGreaterThan(0);
    expect(pair.card(await pair.earlier(before), "claude")).toEqual(line);
    expect(at(alone.card(await alone.earlier(before), "claude"), before - DAY)).toBeGreaterThan(0);
  }
});

test("the week the clocks change is as long as any other: its stretches meet without a gap or an overlap", async () => {
  expect(israelHour(TODAY - 2 * DAY)).not.toBe(israelHour(TODAY - 3 * DAY)); // the change is in these days
  const d = dashboard(weeks("codex", TODAY - 40 * DAY, NOW, TODAY - 3 * DAY + 2 * H)), body = await d.earlier(TODAY - 2 * DAY), pts = d.card(body, "codex").past.flatMap((s: any) => s.pts);
  expect([body.from, body.before]).toEqual([TODAY - 11 * DAY, TODAY - 2 * DAY]);
  expect([pts[0][0], pts.at(-1)[0]]).toEqual([body.from, body.before]);
  expect(pts.every((p: number[], i: number) => !i || p[0]! >= pts[i - 1][0])).toBe(true);
  expect(d.card(body, "codex").past_resets.map((r: any) => r.t)).toEqual([TODAY - 10 * DAY + 2 * H, TODAY - 3 * DAY + 2 * H]);
});
