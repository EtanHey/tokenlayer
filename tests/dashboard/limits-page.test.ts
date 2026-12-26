// The Usage limits page without a browser: what the server adds to the answer for it, and the page's own reading of an
// answer (src/dashboard/limits.js). The page in Chrome is tested at the end of tools-render.test.ts.
import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { limitsSource } from "../../src/dashboard/overview-source";
import { page } from "../../src/dashboard/page";
import { labelHash } from "../../src/lib/hash";
import { limit } from "../../src/limits/history";
import { EMAILS, limitsDashboard, SATURDAY } from "./fixtures/limits";

const H = 3_600_000, now = SATURDAY; // 17:00 in Israel
const context: any = createContext({ Intl });
runInContext(limitsSource(readFileSync("src/dashboard/limits.js", "utf8")), context);
const TL = context.TLLimits;
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const post = (path: string, body: object) => [path, { method: "POST", body: JSON.stringify(body), headers: { Origin: "https://dash.test",
  "Content-Type": "application/json", "X-CSRF-Token": createHmac("sha256", "fixture").update("fixture").digest("hex") } }] as const;
const settle = () => Bun.sleep(5);

// ---------- the server's part ----------
test("the answer names each account by its short name and never carries an address; the handle reveals it on request", async () => {
  const d = limitsDashboard(), body = await (await d.ask("/api/limits")).text(), { who, cards } = JSON.parse(body);
  expect(who[labelHash("a")].name).toBe("harbor.example");
  expect(who[labelHash("b")].name).toBe("lantern.example");
  expect(body).not.toContain("@");
  expect(cards[0].limits[0].each.map((a: any) => a.account)).toEqual([labelHash("a"), labelHash("b")]);
  for (const [provider, id, email] of [["claude", labelHash("b"), EMAILS.b], ["codex", "codex", EMAILS.codex], ["cursor", "grok", EMAILS.cursor]] as const)
    expect(await (await d.ask(...post("/api/identity", { provider, handle: who[id].handle }))).json()).toEqual({ status: "available", email });
});

test("the names stay through a hub outage, as the cards do", async () => {
  const d = limitsDashboard({ before: (sql) => { if (down && sql.includes("proxy_usage")) throw Error("offline"); } });
  let down = false;
  const first = await (await d.ask("/api/limits")).json() as any;
  down = true;
  await d.ask("/api/limits", { headers: { "X-Tokenlayer-Refresh": "1" } });
  await settle();
  const after = await (await d.ask("/api/limits")).json() as any;
  expect(after.cards[0].stale_since).toBeNumber();
  expect(after.who).toEqual(first.who);
});

test("Refresh stores what agy just read before it answers, and only then", async () => {
  const d = limitsDashboard();
  expect(await (await d.ask(...post("/api/refresh", { provider: "antigravity" }))).json()).toMatchObject({ outcome: "read" });
  expect(d.state.collected).toBe(1);
  const failed = limitsDashboard({ refresh: async () => ({ provider: "antigravity", outcome: "failed", joined: null, requested_at: "", attempted_at: "", read_at: null, error: null }) as any });
  await failed.ask(...post("/api/refresh", { provider: "antigravity" }));
  expect(failed.state.collected).toBe(0);
});

// ---------- the page's markup ----------
test("the page has its title, one Refresh and empty frames: no sentence, no old control, nothing the CSP would drop", () => {
  const html = page("t"), main = html.slice(html.indexOf("<main>"), html.indexOf("</main>"));
  expect(main.replace(/<svg[^]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").trim().split(/\s{2,}/)).toEqual(["Usage limits", "Reading…", "Refresh"]);
  expect(main).not.toMatch(/ style="/);
  expect(html).toMatch(/<script src="\/limits\.js\?v=[a-f0-9]{64}" defer>/);
  expect(html).not.toMatch(/overview\.js|span-picker\.js/);
});

// ---------- what the page reads from an answer ----------
const one = (left: number, reset: number | null, at = now - 60_000) => [{ account: "x", rows: [{ at: at - 5 * H, left: Math.min(100, left + 10), reset }, { at, left, reset }] }];

test("a limit with no reading stays unknown: Not read, never 0", () => {
  const l = limit("weekly", "Codex", [{ account: "codex", rows: [] }], now);
  expect(l.left).toBeNull();
  for (const t of [now - H, now, now + H]) expect(TL.valueAt(l, now, t)).toBeNull();
  expect(plain(TL.moments(l, now))).toEqual([]);
  expect(plain(TL.noteOf({ provider: "codex" }, l, now))).toEqual({ icon: "", words: "" });
});

test("one account of two unread: the pool is not read, and the line's last known point is named with its time", () => {
  const read = one(40, now + 30 * H)[0]!;
  const l = limit("weekly", "All models", [read, { account: "y", rows: [] }], now);
  expect(l.left).toBeNull();
  expect(TL.noteOf({}, { ...l, past: [{ kind: "read", pts: [[now - 26 * H, 61.4]] }] }, now).words).toBe("61% left at Fri 15:00");
});

test("both accounts empty: 0% is a reading, it is empty now, and Back names the first reset", () => {
  const dry = (id: string, h: number) => ({ account: id, rows: [{ at: now - 9 * H, left: 30, reset: now + h * H }, { at: now - 3 * H, left: 0, reset: now + h * H }] });
  const l = limit("weekly", "All models", [dry("a", 11), dry("b", 59)], now);
  expect([l.left, l.empty_at, l.capacity]).toEqual([0, now, 200]);
  expect(TL.valueAt(l, now, now).v).toBe(0);
  expect(plain(TL.moments(l, now))).toEqual([{ t: now + 11 * H, word: "Back", waste: 0 }]);
  expect(TL.valueAt(l, now, now + 10 * H).v).toBe(0);
  expect(TL.valueAt(l, now, now + 11 * H).v).toBe(100);
});

test("a reset exactly now: the level after it counts, and the next one is a week away", () => {
  const l = limit("weekly", "Codex", one(12, now), now);
  expect(l.left).toBe(100);
  expect(TL.valueAt(l, now, now)).toMatchObject({ v: 100 });
  expect(TL.moments({ ...l, resets: [{ account: "x", t: now, gain: 88 }, ...l.resets] }, now).every((m: any) => m.t > now)).toBe(true);
  expect(plain(TL.stops(l, now)).filter((t: number) => t === now)).toHaveLength(1);
});

test("a reset that throws something away says how much; one with an empty stretch before it says Back", () => {
  const quiet = limit("weekly", "Codex", one(91, now + 5 * H), now), [next] = TL.moments(quiet, now);
  expect(next).toMatchObject({ t: now + 5 * H, word: "Resets" });
  expect(TL.pct(next.waste)).toMatch(/^8\d%$/);
  const busy = limit("weekly", "Codex", [{ account: "x", rows: [{ at: now - 8 * H, left: 90, reset: now + 60 * H }, { at: now, left: 10, reset: now + 60 * H }] }], now);
  expect(busy.empty_at).toBeCloseTo(now + H, -4);
  expect(plain(TL.moments(busy, now))).toEqual([{ t: now + 60 * H, word: "Back", waste: 0 }]);
});

test("the card's quiet line: the reading's age in an outage, then the five-hour wait, else the burn", () => {
  const l = { ...limit("gemini", "Gemini", one(58, now + 47 * H), now), hold: { until: now + 2 * H, left: 58 } };
  expect(plain(TL.noteOf({ stale_since: now }, l, now))).toEqual({ icon: "clock", words: "Read 16:59" });
  expect(plain(TL.noteOf({ stale_since: null }, l, now))).toEqual({ icon: "pause", words: "5-hour limit back 19:00" });
  expect(TL.noteOf({ stale_since: null }, { ...l, hold: null }, now).words).toMatch(/^Burn \d+\.\d%\/h$/);
});

test("times: the weekday, the date too from six days on; a forecast is said to the hour, close by to ten minutes", () => {
  expect(TL.when(now + 35.3 * H, now)).toBe("Mon 04:18");
  expect(TL.when(now + 7 * 24 * H, now)).toMatch(/^Sat \d+, 17:00$/);
  expect(TL.clock(now + H, now)).toBe("18:00");
  expect(TL.about(now + 30.4 * H, now)).toBe(now + 30 * H);
  expect(TL.about(now + 1.4 * H, now)).toBe(Math.round((now + 1.4 * H) / (H / 6)) * (H / 6));
});

test("an account the server cannot name gets a stable tag, never an address", () => {
  expect(TL.nameOf({ who: {} }, "claude", "3a6c9d6ace987542")).toBe("Account 3A6C9D");
  expect(TL.nameOf({}, "codex", "codex")).toBe("Signed-in account");
});

test("a kept answer from another version is refused; the first load is neither read nor unread", async () => {
  for (const bad of [null, {}, { at: now, cards: [] }, { at: now, cards: [{ limits: [{ id: "weekly" }] }] }]) expect(TL.usable(bad)).toBeNull();
  const answer = await (await limitsDashboard().ask("/api/limits")).json() as any;
  expect(TL.usable(answer).cards.map((c: any) => c.provider)).toEqual(["claude", "codex", "antigravity", "grok"]);
  expect(TL.blank(now).cards[0].limits[0].left).toBeUndefined();
  expect(TL.blank(now, null).cards[0].limits[0].left).toBeNull();
});
