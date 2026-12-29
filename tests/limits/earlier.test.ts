// The earlier answer, `GET /api/limits?before=<ms>`: what it refuses, what it asks the store for, and the line it gives.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createHandler } from "../../src/dashboard/server";
import { labelHash } from "../../src/lib/hash";

const H = 3_600_000, DAY = 24 * H, WEEK = 7 * DAY;
const israelHour = (t: number) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", hourCycle: "h23" }).format(t));
/** Three days after Israel's clocks last changed, so that the change lies in the first days asked for. */
const TODAY = (() => { let t = Math.floor(Date.now() / DAY) * DAY; while (israelHour(t) === israelHour(t - DAY)) t -= DAY; return t + 2 * DAY; })(), NOW = TODAY + 15 * H;
type Read = { id: string; at: number; left: number; reset: number; window?: string; meter?: "weekly" | "fable" };
/** One reading an hour over weeks that each go from 100 to `low` and end at `reset` or whole weeks from it. */
const weeks = (id: string, from: number, to: number, reset: number, low = 30): Read[] => Array.from({ length: Math.ceil((to - from) / H) }, (_, i) => {
  const at = from + i * H, end = reset + Math.ceil((at + 1 - reset) / WEEK) * WEEK;
  return { id, at, left: Math.round(low + (100 - low) * (end - at) / WEEK), reset: end };
});
beforeEach(() => { setSystemTime(NOW); });
afterEach(() => { setSystemTime(); });

/** Each invented proxy row has one header. Apply the query's mapContains predicates before taking minima. */
function claudeFirst(sql: string, rows: Read[]) {
  const where = sql.match(/WHERE provider = 'claude' AND (.+)\s+GROUP BY id/)![1]!;
  const headers = where.replace(/^\((.+)\)$/, "$1").split(" OR ")
    .map(term => term.match(/^mapContains\(ratelimit, '([^']+)'\)$/)![1]!);
  const weekly = sql.match(/minIf\(ts, mapContains\(ratelimit, '([^']+)'\)\)/)?.[1];
  const header = (r: Read) => `anthropic-ratelimit-unified-${r.meter === "fable" ? "7d_oi" : "7d"}-utilization`;
  const first = new Map<string, { id: string; at: number; weekly_at: number | null }>();
  for (const r of rows) {
    if (!headers.includes(header(r))) continue;
    const entry = first.get(r.id) ?? { id: labelHash(r.id), at: r.at, weekly_at: null };
    entry.at = Math.min(entry.at, r.at);
    if (header(r) === weekly) entry.weekly_at = Math.min(entry.weekly_at ?? Infinity, r.at);
    first.set(r.id, entry);
  }
  return [...first.values()];
}

/** A dashboard over the readings given. It answers with the rows of the asked time only and notes every question. */
function dashboard(rows: Read[], accounts = ["one"], held: string[] = [], averageWeek = true) {
  const asked: { table: string; from: number; until: number }[] = [], state = { fail: "", silent: false, disabled: "", slow: null as null | Promise<void> };
  const handler = createHandler({ logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state", averageWeek,
    hub: { observations: async () => state.silent ? Promise.reject(Error("Hub unavailable")) : accounts.map((id) => ({ id, auth_index: id, disabled: id === state.disabled, ...held.includes(id) ? { quota_blocked: true } : {} })) } as any,
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      const table = ["proxy_usage", "vendor_usage", "session_events"].find((t) => sql.includes(t))!, claude = table === "proxy_usage";
      if (state.fail && sql.includes(state.fail)) throw Error("offline");
      const own = rows.filter((r) => table !== "session_events" && claude === (!!r.meter || accounts.includes(r.id))), name = (r: Read) => claude ? labelHash(r.id) : r.id;
      if (/min\((ts|observed_at)\)\) AS at/.test(sql)) {
        asked.push({ table, from: -Infinity, until: Infinity });
        await state.slow;
        if (claude) return claudeFirst(sql, own) as T[];
        return [...new Set(own.map((r) => r.id))].map((id) => ({ id: name({ id } as Read), at: Math.min(...own.filter((r) => r.id === id).map((r) => r.at)) })) as T[];
      }
      const [from, until] = [...sql.matchAll(/fromUnixTimestamp64Milli\((\d+)\)/g)].map((m) => Number(m[1])) as [number, number];
      asked.push({ table, from, until });
      return own.filter((r) => r.at >= from && r.at < until).map((r) => claude ? { credential: name(r), meter: r.meter ?? "weekly", at: r.at, u: (100 - r.left) / 100, reset: r.reset, available: r.at }
        : { vendor: name(r), window: r.window ?? "7d", at: r.at, pct: 100 - r.left, reset: r.reset }) as T[];
    } } });
  const get = (query = "", headers = {}) => handler(new Request("https://example.test/api/limits" + query, { headers: { "Tailscale-User-Login": "viewer", ...headers } }));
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

test("closed days are kept: the same days again ask nothing, a week further back only the days not read yet", async () => {
  const d = dashboard(weeks("codex", TODAY - 60 * DAY, NOW, TODAY + 2 * DAY), undefined, undefined, false), before = TODAY - 2 * DAY;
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
  const start = TODAY - 30 * DAY + 5 * H, d = dashboard([...weeks("one", start, NOW, TODAY + DAY), ...weeks("codex", TODAY - 12 * DAY, NOW, TODAY + 2 * DAY)], undefined, undefined, false);
  const near = await d.earlier(TODAY - 7 * DAY), far = await d.earlier(TODAY - 14 * DAY);
  expect([near.oldest, far.oldest]).toEqual([start, start]);
  expect(d.card(near, "codex").past[0].pts[0][0]).toBe(TODAY - 12 * DAY); // from its first reading, not before
  expect(d.card(far, "codex")).toEqual({ id: "weekly", past: [], past_resets: [], meter: "codex 7d" });
  expect(d.card(far, "claude").past.length).toBeGreaterThan(0);
  for (const provider of ["grok", "antigravity"]) for (const body of [near, far]) expect(d.card(body, provider).past).toEqual([]);
  // The oldest edge: nothing can lie before it, so no day is asked for. The day it lies on is still read.
  const fresh = dashboard([...weeks("one", start, NOW, TODAY + DAY)], undefined, undefined, false), none = await fresh.earlier(TODAY - 30 * DAY);
  expect(none.cards.flatMap((c: any) => c.limits).every((l: any) => !l.past.length && !l.past_resets.length)).toBe(true);
  expect(fresh.asked.filter((q) => q.from !== -Infinity && q.until < TODAY)).toEqual([]);
  expect(d.card(await d.earlier(TODAY - 29 * DAY), "claude").past[0].pts[0][0]).toBe(start);
});

test("Fable-only readings open Earlier at the first point without a weekly line", async () => {
  const first = TODAY - 8 * DAY + 2 * H, before = TODAY - DAY;
  const row = { id: "one", meter: "fable" as const, reset: first + WEEK };
  const d = dashboard([{ ...row, at: first + H, left: 60 }, { ...row, at: first, left: 80 }], ["one"], [], false);
  const body = await d.earlier(before), [weekly, fable] = body.cards[0].limits;
  expect([body.oldest, weekly.past, fable.past[0]]).toEqual([first, [], { kind: "read", pts: [[first, 80], [first + H, 60]] }]);
  expect(d.days("proxy_usage")).toContainEqual([-8, 0]);
  d.forget();
  expect(await d.earlier(before)).toEqual(body);
  expect(d.asked).toEqual([]);
});

test("Fable starts Earlier without moving another account's weekly line", async () => {
  const first = TODAY - 8 * DAY + 2 * H, before = TODAY - DAY, start = first + DAY;
  const weekly = weeks("two", start, start + 2 * H, start + WEEK);
  const d = dashboard([{ id: "one", meter: "fable", at: first, left: 80, reset: first + WEEK }, ...weekly], ["one", "two"], [], false);
  const body = await d.earlier(before);
  expect(d.card(body, "claude").past[0].pts).toEqual(weekly.map(r => [r.at, r.left]));
  expect(body.oldest).toBe(first);
});

test("Fable history for disabled and missing accounts cannot open Earlier", async () => {
  const rows = ["two", "gone"].map(id => ({ id, meter: "fable" as const, at: TODAY - 8 * DAY, left: 80, reset: TODAY - DAY }));
  const d = dashboard(rows, ["one", "two"], [], false);
  d.state.disabled = "two";
  const body = await d.earlier(TODAY - DAY);
  expect(body.oldest).toBeNull();
  expect(body.cards[0].limits.map((l: { past: unknown }) => l.past)).toEqual([[], []]);
});

test("Refresh finds the first vendor reading after an empty earlier answer", async () => {
  const rows: Read[] = [], d = dashboard(rows, [], [], false), before = TODAY - 7 * DAY;
  expect((await d.earlier(before)).oldest).toBeNull();
  const first = before - DAY;
  rows.push({ id: "codex", at: first, left: 60, reset: before + DAY });
  expect((await d.earlier(before)).oldest).toBeNull();
  const questions = () => d.days("vendor_usage").filter(q => q === "first").length;
  expect(questions()).toBe(1);
  const response = await d.get("?before=" + before, { "X-Tokenlayer-Refresh": "1" });
  expect(response.status).toBe(200);
  const body = await response.json() as any;
  expect([body.oldest, d.card(body, "codex").past.length > 0]).toEqual([first, true]);
  expect((await d.earlier(before)).oldest).toBe(first);
  expect(questions()).toBe(2);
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

test("a vendor that was not read after its reset has no line there; an empty Claude account keeps its refill", async () => {
  const before = TODAY - 9 * DAY, from = before - 9 * DAY, reset = from - 2 * DAY;
  for (const left of [0, 40]) {
    const last = (id: string): Read[] => [{ id, at: reset - 2 * DAY, left: 60, reset }, { id, at: reset - DAY, left, reset }];
    const d = dashboard([...last("codex"), ...last("one")]), body = await d.earlier(before);
    expect([left, d.card(body, "codex")]).toEqual([left, { id: "weekly", past: [], past_resets: [] }]);
    expect(at(d.card(body, "claude"), before - DAY)).toBe(left ? null : 100); // as before: only an empty account is known to be full again
    // Where its last reading lies: up to it, and an empty meter up to its reset, but never a level after the reset.
    const line = d.card(await d.earlier(before - 7 * DAY), "codex"), pts = line.past.flatMap((s: any) => s.pts);
    expect(pts.at(-1)).toEqual(left ? [reset - DAY, 40] : [reset, 0]);
    expect(line.past_resets).toEqual([]);
  }
  // Read again later: the reset is a fact, and the days between are not known, as before.
  const again = dashboard([{ id: "codex", at: reset - DAY, left: 40, reset }, { id: "codex", at: reset + 3 * DAY, left: 80, reset: reset + WEEK }]);
  const line = again.card(await again.earlier(before), "codex");
  expect(line.past[0].kind).toBe("unknown");
  expect(at(line, reset + 3 * DAY)).toBe(80);
});

test("a row that comes late is there after ten minutes, one for an older day after a day; a forced read has it at once", async () => {
  const rows = weeks("codex", TODAY - 40 * DAY, NOW, TODAY + 2 * DAY), d = dashboard(rows), before = TODAY - 2 * DAY;
  const has = async (t: number, left: number) => d.card(await d.earlier(before), "codex").past.some((s: any) => s.pts.some((p: number[]) => p[0] === t && p[1] === left));
  const late = (day: number, left: number) => { const t = TODAY - day * DAY + 5 * H + 60_000; rows.push({ id: "codex", at: t, left, reset: rows.find((r) => r.at > t)!.reset }); return t; };
  await d.earlier(before);
  const near = late(3, 1), far = late(9, 5);
  setSystemTime(NOW + 10 * 60_000 - 1);
  expect([await has(near, 1), await has(far, 5)]).toEqual([false, false]);
  setSystemTime(NOW + 10 * 60_000);
  d.forget();
  expect([await has(near, 1), await has(far, 5)]).toEqual([true, false]);
  expect(d.days("vendor_usage")).toEqual([[-3, -1]]); // only the days that a row can still come for
  const other = late(8, 3);
  const forced = await (await d.get("?before=" + before, { "X-Tokenlayer-Refresh": "1" })).json() as any;
  for (const [t, left] of [[far, 5], [other, 3]]) expect(d.card(forced, "codex").past.flatMap((s: any) => s.pts)).toContainEqual([t, left]);
  // A day later the older days are read again too: a late row comes, and one the store has let go of is gone.
  const last = late(10, 7);
  rows.splice(rows.findIndex((r) => r.at === other), 1);
  setSystemTime(NOW + DAY + 10 * 60_000);
  expect([await has(last, 7), await has(other, 3)]).toEqual([true, false]);
});

test("the week the clocks change is as long as any other: its stretches meet without a gap or an overlap", async () => {
  expect(israelHour(TODAY - 2 * DAY)).not.toBe(israelHour(TODAY - 3 * DAY)); // the change is in these days
  const d = dashboard(weeks("codex", TODAY - 40 * DAY, NOW, TODAY - 3 * DAY + 2 * H)), body = await d.earlier(TODAY - 2 * DAY), pts = d.card(body, "codex").past.flatMap((s: any) => s.pts);
  expect([body.from, body.before]).toEqual([TODAY - 11 * DAY, TODAY - 2 * DAY]);
  expect([pts[0][0], pts.at(-1)[0]]).toEqual([body.from, body.before]);
  expect(pts.every((p: number[], i: number) => !i || p[0]! >= pts[i - 1][0])).toBe(true);
  expect(d.card(body, "codex").past_resets.map((r: any) => r.t)).toEqual([TODAY - 10 * DAY + 2 * H, TODAY - 3 * DAY + 2 * H]);
});

test("a hub that has not answered since the start: the vendors have their line, only Claude's is missing, until the hub is back", async () => {
  const d = dashboard([...weeks("one", TODAY - 28 * DAY, NOW, TODAY + 2 * DAY), ...weeks("codex", TODAY - 28 * DAY, NOW, TODAY + 2 * DAY)]), before = TODAY - 7 * DAY;
  d.state.silent = true;
  const alone = await d.earlier(before);
  expect(d.card(alone, "claude")).toEqual({ id: "weekly", past: null, past_resets: [] });
  expect(at(d.card(alone, "codex"), before - 2 * DAY)).toBeGreaterThan(0);
  expect(alone.oldest).toBe(TODAY - 28 * DAY);
  d.state.silent = false;
  setSystemTime(NOW + 60_000);
  await d.get(); // the page asks for today's answer each minute
  await Bun.sleep(5);
  const both = await d.earlier(before);
  expect(at(d.card(both, "claude"), before - 2 * DAY)).toBe(at(d.card(both, "codex"), before - 2 * DAY));
  expect(d.card(both, "codex")).toEqual(d.card(alone, "codex"));
});

test("an earlier week keeps its meter window when a refresh changes it during the read", async () => {
  const rows = weeks("codex", TODAY - 28 * DAY, NOW, TODAY + 2 * DAY), before = TODAY - WEEK;
  const d = dashboard(rows, undefined, undefined, false), gate = Promise.withResolvers<void>();
  const left = async () => d.card(await (await d.get()).json(), "codex").left;
  expect(await left()).toBe(rows.at(-1)!.left);
  d.state.slow = gate.promise;
  const early = d.earlier(before);
  for (let i = 0; i < 100 && !d.days("vendor_usage").includes("first"); i++) await Bun.sleep(1);
  expect(d.days("vendor_usage")).toContain("first");
  rows.push({ id: "codex", at: NOW + 1, left: 13, reset: TODAY + DAY, window: "5h" });
  setSystemTime(NOW + 60_000);
  for (let i = 0; i < 100 && await left() !== 13; i++) await Bun.sleep(1);
  expect(await left()).toBe(13);
  gate.resolve();
  expect(at(d.card(await early, "codex"), before - DAY)).toBe(rows.find(r => r.at === before - DAY)!.left);
  expect(d.card(await d.earlier(before), "codex").past).toEqual([]);
  // Each says which meter it is of, as the main answer does; a card that can have only one says nothing.
  expect([d.card(await early, "codex").meter, d.card(await d.earlier(before), "codex").meter]).toEqual(["codex 7d", "codex 5h"]);
  expect(d.card(await (await d.get()).json(), "codex").meter).toBe("codex 5h");
  expect((await early).cards.filter((c: any) => c.limits.some((l: any) => "meter" in l)).map((c: any) => c.provider)).toEqual(["codex"]);
});

test("the hub comes back while an earlier read is under way: Claude's line is still missing, not empty", async () => {
  const d = dashboard([...weeks("one", TODAY - 28 * DAY, NOW, TODAY + 2 * DAY), ...weeks("codex", TODAY - 28 * DAY, NOW, TODAY + 2 * DAY)]), before = TODAY - 7 * DAY;
  const accounts = async () => (await (await d.get()).json() as any).cards[0].accounts, gate = Promise.withResolvers<void>();
  d.state.silent = true;
  expect(await accounts()).toBe(0);
  d.state.slow = gate.promise;
  const early = d.earlier(before);
  for (let i = 0; i < 100 && !d.days("proxy_usage").includes("first"); i++) await Bun.sleep(1);
  d.state.silent = false;
  setSystemTime(NOW + 60_000);
  for (let i = 0; i < 100 && !(await accounts()); i++) await Bun.sleep(1);
  expect(await accounts()).toBe(1); // today's answer knows the account now, and the earlier read is still held back
  gate.resolve();
  expect(d.card(await early, "claude")).toEqual({ id: "weekly", past: null, past_resets: [] });
  expect(at(d.card(await d.earlier(before), "claude"), before - 2 * DAY)).toBeGreaterThan(0); // the next one has it
});
