// The Usage limits page without a browser: what the server adds to the answer for it, and the page's own reading of an
// answer (src/dashboard/limits.js). The page in Chrome is tested at the end of tools-render.test.ts.
import { expect, setSystemTime, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { shortLabel } from "../../src/dashboard/overview";
import { limitsSource } from "../../src/dashboard/overview-source";
import { page } from "../../src/dashboard/page";
import { vendorCollector } from "../../src/dashboard/vendor-history";
import { labelHash } from "../../src/lib/hash";
import { limit } from "../../src/limits/history";
import { EMAILS, limitsDashboard, SATURDAY } from "./fixtures/limits";

const H = 3_600_000, now = SATURDAY; // 17:00 in Israel

test("the dashboard Saturday stays fixed when the real clock advances", () => {
  // Load the fixture in a fresh process so the module cache cannot hide a moving date.
  const later = Bun.spawnSync([process.execPath, "-e", `
    Date.now = () => ${SATURDAY + 28 * 24 * H};
    console.log((await import("./tests/dashboard/fixtures/limits")).SATURDAY);
  `]);
  expect(later.exitCode).toBe(0);
  expect(Number(later.stdout.toString())).toBe(SATURDAY);
});

const context: any = createContext({ Intl });
runInContext(limitsSource(readFileSync("src/dashboard/limits.js", "utf8")), context);
const TL = context.TLLimits;
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const post = (path: string, body: object) => [path, { method: "POST", body: JSON.stringify(body), headers: { Origin: "https://dash.test",
  "Content-Type": "application/json", "X-CSRF-Token": createHmac("sha256", "fixture").update("fixture").digest("hex") } }] as const;
const settle = () => Bun.sleep(5), again = { headers: { "X-Tokenlayer-Refresh": "1" } };
/** Every account's name and handle in an answer, whichever card it stands on. */
const whoIn = (body: any) => body.who ?? Object.assign({}, ...body.cards.map((c: any) => c.who));

// ---------- the server's part ----------
test("the answer names each account by its short name and never carries an address; the handle reveals it on request", async () => {
  const d = limitsDashboard(), body = await (await d.ask("/api/limits")).text(), { cards } = JSON.parse(body), who = whoIn(JSON.parse(body));
  expect(who[labelHash("a")].name).toBe("harbor.example");
  expect(who[labelHash("b")].name).toBe("lantern.example");
  expect(body).not.toContain("@");
  expect(cards[0].limits[0].each.map((a: any) => a.account)).toEqual([labelHash("a"), labelHash("b")]);
  for (const [provider, id, email] of [["claude", labelHash("b"), EMAILS.b], ["codex", "codex", EMAILS.codex], ["cursor", "grok", EMAILS.cursor]] as const)
    expect(await (await d.ask(...post("/api/identity", { provider, handle: who[id].handle }))).json()).toEqual({ status: "available", email });
});

test("names and handles are those of the reading their card is made of: a kept card keeps its own", async () => {
  const d = limitsDashboard({ before: (sql) => { if (down && sql.includes("proxy_usage")) throw Error("offline"); } });
  let down = false;
  const first = whoIn(await (await d.ask("/api/limits")).json());
  // The numbers cannot be renewed, while the hub answers, now with another address on the account.
  down = true;
  d.state.emails.a = "east@other.example";
  await d.ask("/api/limits", again);
  await settle();
  const kept = await (await d.ask("/api/limits")).json() as any;
  expect(kept.cards[0].stale_since).toBeNumber();
  expect(whoIn(kept)).toEqual(first);
  down = false;
  await d.ask("/api/limits", again);
  await settle();
  const after = await (await d.ask("/api/limits")).json() as any;
  expect(after.cards[0].stale_since).toBeNull();
  expect(whoIn(after)[labelHash("a")].name).toBe("other.example");
  expect(whoIn(after)[labelHash("a")].handle).not.toBe(first[labelHash("a")].handle);
});

test("whatever stands in an account's address, its name holds no @", async () => {
  const d = limitsDashboard();
  Object.assign(d.state.emails, { a: "a@b@c", b: "d@e@f" });
  const who = whoIn(await (await d.ask("/api/limits")).json());
  expect([who[labelHash("a")].name, who[labelHash("b")].name]).toEqual(["b", "e"]);
  expect(["a@b@c", "@", ""].map(shortLabel)).toEqual(["b", "unnamed account", "unnamed account"]);
});

test("Refresh stores what agy just read before it answers, and only then", async () => {
  const d = limitsDashboard();
  expect(await (await d.ask(...post("/api/refresh", { provider: "antigravity" }))).json()).toMatchObject({ outcome: "read", stored: true });
  expect(d.state.collected).toBe(1);
  const failed = limitsDashboard({ refresh: async () => ({ provider: "antigravity", outcome: "failed", joined: null, requested_at: "", attempted_at: "", read_at: null, error: null }) as any });
  await failed.ask(...post("/api/refresh", { provider: "antigravity" }));
  expect(failed.state.collected).toBe(0);
});

test("Refresh waits for a collection that starts after agy wrote, not for the one already running", async () => {
  const file = (read: number, left: number) => ({ read_at: new Date(read).toISOString(), attempted_at: "", last_error: null, pools: [
    { id: "gemini", weekly: { left_pct: left, refreshes_at: null }, five_hour: { left_pct: null, refreshes_at: null } }] }) as any;
  const at = Date.now(), slow = Promise.withResolvers<void>(), stored: any[] = [];
  let agy = file(at - 60_000, 58);
  const collect = vendorCollector({ queryJSON: async () => [], insert: async (_table, rows) => { if (!stored.length) await slow.promise; stored.push(...rows); } },
    async () => ({ error: "none" }) as any, () => at, async () => agy);
  const running = collect(); // the minute's own: it has read the old file and is still storing it
  await settle();
  const d = limitsDashboard({ collect: () => ((collect as any).fresh ?? collect)(), refresh: async () => {
    agy = file(at, 31);
    return { provider: "antigravity", outcome: "read", joined: null, requested_at: "", attempted_at: "", read_at: agy.read_at, error: null };
  } });
  const answer = d.ask(...post("/api/refresh", { provider: "antigravity" }));
  await settle();
  slow.resolve();
  expect(await (await answer).json()).toMatchObject({ outcome: "read", stored: true });
  expect(stored.map((r) => r.pct)).toEqual([42, 69]);
  await running;
});

test("Refresh says stored only when the history holds the reading agy just made", async () => {
  const at = Date.now(), iso = (t: number) => new Date(t).toISOString(), vendor = { pct: 40, observed_at: iso(at - 60_000), window: "7d", resets_at: null, windows: [] };
  const file = (read: number) => ({ read_at: iso(read), attempted_at: "", last_error: null, pools: [
    { id: "gemini", weekly: { left_pct: 58, refreshes_at: null }, five_hour: { left_pct: null, refreshes_at: null } }] }) as any;
  // What the collection finds in agy's file, and whether the store has that reading already.
  const refreshed = async (found: any, already = false) => {
    const put: any[] = [];
    const collect = vendorCollector({ queryJSON: async () => (already ? [{ vendor: "antigravity-gemini-weekly", observed_at: iso(at).replace("T", " ").replace("Z", "") }] : []) as any,
      insert: async (_table, rows) => { put.push(...rows); } }, async () => ({ vendors: { codex: vendor, cursor: vendor, antigravity: vendor } }) as any, () => at, async () => found);
    const d = limitsDashboard({ collect: collect.fresh, refresh: async () => ({ provider: "antigravity", outcome: "read", joined: null, requested_at: "", attempted_at: "", read_at: iso(at), error: null }) });
    const { stored } = await (await d.ask(...post("/api/refresh", { provider: "antigravity" }))).json() as any;
    return [stored, put.map((r) => r.vendor)];
  };
  const others = ["codex", "cursor", "antigravity"];
  expect(await refreshed(null)).toEqual([false, others]); // the file could not be read: the others are stored, and the run ends well
  expect(await refreshed(file(at - 600_000))).toEqual([false, [...others, "antigravity-gemini-weekly"]]); // still the reading before
  expect(await refreshed(file(at))).toEqual([true, [...others, "antigravity-gemini-weekly"]]);
  expect(await refreshed(file(at), true)).toEqual([true, others]); // the minute's own round was quicker
});

test("a store that hangs does not hold Refresh: it answers in time and says the reading is not stored yet", async () => {
  const d = limitsDashboard({ collect: () => new Promise(() => {}), collectLimit: 20 });
  const answer = await Promise.race([d.ask(...post("/api/refresh", { provider: "antigravity" })), Bun.sleep(1000)]);
  expect(await answer?.json()).toMatchObject({ outcome: "read", stored: false });
  const broken = limitsDashboard({ collect: async () => { throw Error("offline"); } });
  expect(await (await broken.ask(...post("/api/refresh", { provider: "antigravity" }))).json()).toMatchObject({ outcome: "read", stored: false });
});

test("a forced read during another build is followed by one that starts after it, and the answer says a newer one is coming", async () => {
  let builds = 0, gate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  const d = limitsDashboard({ averageWeek: false, before: async (sql) => { if (/ORDER BY vendor, window, at/.test(sql)) { builds++; await gate?.promise; } } });
  const read = async (init = {}) => (await d.ask("/api/limits", init)).headers.get("X-Tokenlayer-Pending");
  expect(await read()).toBeNull();
  gate = Promise.withResolvers<void>();
  expect(await read(again)).toBe("1");
  await settle();
  expect(await read(again)).toBe("1"); // asked for after the running build read the store
  expect(await read(again)).toBe("1");
  gate.resolve();
  await settle();
  expect(builds).toBe(3);
  expect(await read()).toBeNull();
});

test("a forced read during the very first build is followed by a second one, and the first answer does not wait for it", async () => {
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let builds = 0;
  const d = limitsDashboard({ averageWeek: false, before: async (sql) => { if (/ORDER BY vendor, window, at/.test(sql)) await gates[builds++]?.promise; } });
  const first = d.ask("/api/limits");
  await settle();
  const forced = d.ask("/api/limits", again); // the first build has read the store by now
  await settle();
  gates[0]!.resolve();
  expect([(await first).status, (await forced).headers.get("X-Tokenlayer-Pending")]).toEqual([200, "1"]);
  await settle();
  expect(builds).toBe(2);
  gates[1]!.resolve();
  await settle();
  expect((await d.ask("/api/limits")).headers.get("X-Tokenlayer-Pending")).toBeNull();
  expect(builds).toBe(2);
});

// ---------- the page's markup ----------
test("the page has its title, one Refresh and empty frames: no sentence, no old control, nothing the CSP would drop", () => {
  const html = page("t"), main = html.slice(html.indexOf("<main>"), html.indexOf("</main>"));
  expect(main.replace(/<svg[^]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").trim().split(/\s{2,}/)).toEqual(["Usage limits", "Reading…", "Refresh", "Now"]);
  expect(main).toMatch(/<button[^>]* id="to-now"[^>]* hidden>Now<\/button>/); // there only once he has gone back
  expect(main).not.toMatch(/ style="/);
  expect(html).toMatch(/<script src="\/limits\.js\?v=[a-f0-9]{64}" defer>/);
  expect(html).not.toMatch(/overview\.js|span-picker\.js/);
});

// ---------- what the page reads from an answer ----------
const one = (left: number, reset: number | null, at = now - 60_000) => [{ account: "x", rows: [{ at: at - 5 * H, left: Math.min(100, left + 10), reset }, { at, left, reset }] }];

test("a limit with no reading stays unknown: never 0", () => {
  const l = limit("weekly", "Codex", [{ account: "codex", rows: [] }], now);
  expect(l.left).toBeNull();
  for (const t of [now - H, now, now + H]) expect(TL.valueAt(l, t)).toBeNull();
  expect(plain(TL.moments(l, now))).toEqual([]);
  expect(plain(TL.noteOf({ provider: "codex" }, l, now))).toEqual({ icon: "", words: "" });
});

test("one account of two unread: the pool is not read, and the line's last known point is named with its time", () => {
  const read = one(40, now + 30 * H)[0]!;
  const l = limit("weekly", "All models", [read, { account: "y", rows: [] }], now);
  expect(l.left).toBeNull();
  expect(TL.noteOf({}, { ...l, past: [{ kind: "read", pts: [[now - 26 * H, 61.4]] }] }, now).words).toBe("61% left at Fri 15:00");
});

test("accounts that were never read: the note counts them, and quotes no sum that leaves them out", async () => {
  const words = (unread: number) => TL.noteOf({ accounts: 3 }, { left: null, unread, past: [{ kind: "read", pts: [[now - H, 66]] }] }, now).words;
  expect([words(1), words(2)]).toEqual(["2 of 3 accounts read", "1 of 3 accounts read"]);
  const d = limitsDashboard({ scene: "third", averageWeek: false });
  await d.ask("/api/limits");
  await settle();
  await d.ask("/api/limits", again);
  await settle();
  const a = TL.usable(await (await d.ask("/api/limits")).json()), l = a.cards[0].limits[0];
  expect([a.cards[0].accounts, l.left, l.unread, l.past.length > 0]).toEqual([3, null, 1, true]);
  expect(TL.usable(plain(a)).cards[0].limits[0].unread).toBe(1); // also from the browser's store
  const kept = plain(a); // an answer from before there was such a count
  for (const l of kept.cards[0].limits) delete l.unread;
  expect(TL.noteOf(TL.usable(kept).cards[0], TL.usable(kept).cards[0].limits[0], now).words).toMatch(/^\d+% left at /);
  for (const wrong of [0, 1.5, "1"]) { const b = plain(a); b.cards[0].limits[0].unread = wrong; expect(TL.usable(b)).toBeNull(); }
});

test("both accounts empty: 0% is a reading, it is empty now, and Back names the first reset", () => {
  const dry = (id: string, h: number) => ({ account: id, rows: [{ at: now - 9 * H, left: 30, reset: now + h * H }, { at: now - 3 * H, left: 0, reset: now + h * H }] });
  const l = limit("weekly", "All models", [dry("a", 11), dry("b", 59)], now);
  expect([l.left, l.empty_at, l.capacity]).toEqual([0, now, 200]);
  expect(TL.valueAt(l, now).v).toBe(0);
  expect(plain(TL.moments(l, now))).toEqual([{ t: now + 11 * H, word: "Back", waste: 0 }]);
  expect(plain(TL.noteOf({}, l, now))).toEqual({ icon: "", words: "Back Sun 04:00" }); // no pace out of nothing
  expect(TL.valueAt(l, now + 10 * H).v).toBe(0);
  expect(TL.valueAt(l, now + 11 * H).v).toBe(100);
});

test("Back names the moment the line is above 0 again, not a reset that gives nothing", () => {
  const all = (h: number) => ({ rows: [{ at: now - 9 * H, left: 30, reset: now + h * H }, { at: now - H, left: 0, reset: now + h * H }] });
  const fable = (left: number, h: number, gate: number) => limit("fable", "Fable", [{ account: "a", rows: [{ at: now - H, left, reset: now + h * H }], all: all(gate) }], now);
  // Fable's own reset comes first, but All models holds the account back until +8 h.
  const held = fable(40, 2, 8);
  expect(held.resets[0]).toMatchObject({ t: now + 2 * H, gain: 0 });
  expect(plain(TL.moments(held, now))).toEqual([{ t: now + 8 * H, word: "Back", waste: 0 }]);
  expect(TL.valueAt(held, now + 7 * H).v).toBe(0);
  expect(TL.valueAt(held, now + 8 * H).v).toBe(100);
  // The other order: All models is back at +2 h with Fable's 40 still there, before Fable's own reset.
  const freed = fable(40, 8, 2);
  expect(plain(TL.moments(freed, now)).map((m: any) => [m.word, (m.t - now) / H])).toEqual([["Back", 2], ["Resets", 8]]);
  expect(TL.valueAt(freed, now + 2 * H).v).toBe(40);
  expect(plain(TL.stops(freed, now))).toContain(now + 2 * H);
});

test("a reset exactly now: the level after it counts, and the next one is a week away", () => {
  const l = limit("weekly", "Codex", one(12, now), now);
  expect(l.left).toBe(100);
  expect(TL.valueAt(l, now)).toMatchObject({ v: 100 });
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
  expect(plain(TL.noteOf({ stale_since: null }, l, now))).toEqual({ icon: "pause", words: "Paused until 19:00, 5-hour limit" });
  expect(TL.noteOf({ stale_since: null }, l, now + 3 * H).words).toMatch(/^Burn/); // kept past the wait's end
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
  expect(TL.nameOf({ provider: "claude", who: {} }, "3a6c9d6ace987542")).toBe("Account 3A6C9D");
  expect(TL.nameOf({ provider: "codex", who: { codex: { handle: "h" } } }, "codex")).toBe("Signed-in account");
});

test("an account's reset: not known only when the vendor named none; a passed one gives way to the next, or has passed", () => {
  const l = { resets: [{ account: "a", t: now + 9 * H, gain: 60 }] }, words = (account: string, reset: number | null) => TL.resetWords(l, { account, reset }, now);
  expect([words("a", null), words("a", now + H), words("a", now - H), words("b", now - H)]).toEqual(["Reset not known", "Resets Sat 18:00", "Resets Sun 02:00", "Reset passed"]);
});

test("an answer with one value it cannot have is refused whole; its kept copy is accepted again", async () => {
  const text = await (await limitsDashboard({ scene: "empty" }).ask("/api/limits")).text(), a = labelHash("a");
  const good = TL.usable(JSON.parse(text));
  expect(plain(TL.usable(plain(good)))).toEqual(plain(good));
  const each = (b: any) => b.cards[0].limits[1].each;
  expect(each(good).map((e: any) => e.blocked_by)).toEqual(["all", "all"]); // the fixed word itself passes
  const damage: Record<string, (b: any) => void> = {
    "an address as a name": (b) => { b.cards[0].who[a].name = "someone@example.com"; },
    "a name that is no word": (b) => { b.cards[0].who[a].name = 0; },
    "an address as a handle": (b) => { b.cards[1].who.codex.handle = "someone@example.com"; },
    "an address as an account's key": (b) => { b.cards[0].who["someone@example.com"] = {}; },
    "an address as an account": (b) => { each(b)[0].account = "someone@example.com"; },
    "an address at a reset ahead": (b) => { b.cards[0].limits[0].resets[0].account = "someone@example.com"; },
    "an address at a past reset": (b) => { b.cards[2].limits[0].past_resets[0].account = "someone@example.com"; },
    "an address as an allowance": (b) => { b.cards[2].extra[0].label = "someone@example.com"; },
    "serving as a word": (b) => { each(b)[0].serving = "false"; },
    "no serving": (b) => { delete each(b)[0].serving; },
    "blocked by something else": (b) => { each(b)[0].blocked_by = "weekly"; },
    "a saved reset as a number": (b) => { b.cards[2].limits[0].past_resets[0].used_saved = 1; },
    "another kind of line": (b) => { b.cards[1].limits[0].past[0].kind = "guessed"; },
  };
  const let_in = Object.keys(damage).filter((name) => { const b = JSON.parse(text); damage[name]!(b); return TL.usable(b) !== null; });
  expect(let_in).toEqual([]);
});

// The server dates its queries with Date.now(). Keep it on the same Saturday as the readings and the page.
async function saturdayAnswer(scene: "busy" | "usual") {
  setSystemTime(now);
  try {
    const d = limitsDashboard({ scene });
    let r = await d.ask("/api/limits");
    for (let i = 0; i < 100 && r.headers.has("X-Tokenlayer-Pending"); i++) { await settle(); r = await d.ask("/api/limits"); }
    return await r.text();
  } finally { setSystemTime(); }
}

test("an average week: read whole or the answer is refused, none in an answer from before it; the readout stops at its end, a view of earlier weeks has none", async () => {
  const text = await saturdayAnswer("busy"), l = TL.usable(JSON.parse(text)).cards[0].limits[0], of = (b: any) => b.cards[0].limits[0];
  expect(plain(l.average)).toEqual(of(JSON.parse(text)).average);
  expect(Object.keys(l.average)).toEqual(["weeks", "per_h", "empty_at", "future"]);
  const damage: ((b: any) => void)[] = [(b) => { of(b).average.per_h = "1.4"; }, (b) => { delete of(b).average.empty_at; }, (b) => { of(b).average.future[1] = [now, null]; }, (b) => { of(b).average = 3; }];
  for (const harm of damage) { const b = JSON.parse(text); harm(b); expect(TL.usable(b)).toBeNull(); }
  const old = JSON.parse(text);
  delete of(old).average;
  expect(TL.usable(old).cards[0].limits[0].average).toBeNull();
  expect(TL.stops(l, now)).toContain(l.average.empty_at);
  expect(TL.stops({ ...l, average: null }, now)).toHaveLength(TL.stops(l, now).length - 1);
  expect(TL.stops({ ...l, left: 0 }, now)).not.toContain(l.average.empty_at);
  expect(TL.pastOnly(l, []).average).toBeNull();
  expect(TL.blank(now).cards[0].limits[0].average).toBeNull();
});

test("a kept answer from another version is refused; the first load is neither read nor unread", async () => {
  for (const bad of [null, {}, { at: now, cards: [] }, { at: now, cards: [{ limits: [{ id: "weekly" }] }] }]) expect(TL.usable(bad)).toBeNull();
  const answer = await (await limitsDashboard().ask("/api/limits")).json() as any;
  expect(TL.usable({ ...answer, cards: [...answer.cards].reverse() }).cards.map((c: any) => c.provider)).toEqual(["claude", "codex", "antigravity", "grok"]);
  expect(TL.blank(now).cards[0].limits[0].left).toBeUndefined();
  expect(TL.blank(now, null).cards[0].limits[0].left).toBeNull();
});

// ---------- going back ----------
const DAY = 24 * H, WEEK = 7 * DAY;
test("each step back is one week: the same weekdays and hours stand at the same places, also when the clocks change in it", () => {
  const local = (t: number, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", ...o }).format(t);
  // Five days after each of the last two times Israel's clocks changed: one went forward, one back.
  const changes: number[] = [], hour = (t: number) => Number(local(t, { hour: "2-digit" }));
  for (let t = now; changes.length < 2; t -= DAY) if (hour(t) !== hour(t - DAY)) changes.push(t + 5 * DAY);
  expect(changes.map((t) => hour(t) - hour(t - 10 * DAY)).sort()).toEqual([-1, 1]);
  for (const at of [now, ...changes]) for (const weeks of [0, 1, 2, 5]) {
    const { from, to, days } = plain(TL.windowAt(at, weeks));
    expect([from, to]).toEqual([at - 4 * DAY - weeks * WEEK, at + 10 * DAY - weeks * WEEK]);
    expect(days.length).toBe(14);
    for (const t of days) expect(local(t, { hour: "2-digit", minute: "2-digit" })).toBe("00:00");
    expect(new Set(days.map((t: number) => local(t, { day: "numeric", month: "short" }))).size).toBe(14);
    expect(days.map((t: number) => local(t, { weekday: "short" }))).toEqual(plain(TL.windowAt(at, 0)).days.map((t: number) => local(t, { weekday: "short" })));
  }
});

test("a line is cut at both ends; of a reset on the edge the earlier part keeps the level before it", () => {
  const line = [{ kind: "read", pts: [[0, 80], [10, 40], [10, 100], [20, 60]] }];
  expect(plain(TL.cut(line, 5, 15))).toEqual([{ kind: "read", pts: [[5, 60], [10, 40], [10, 100], [15, 80]] }]);
  expect(plain(TL.cut(line, 0, 10))).toEqual([{ kind: "read", pts: [[0, 80], [10, 40]] }]);
  expect(plain(TL.cut(line, 10, 20))[0].pts.slice(-2)).toEqual([[10, 100], [20, 60]]);
  expect(plain(TL.cut(line, 30, 40))).toEqual([]);
});

test("the earlier stretches meet without a gap: what is still missing is asked for from a closed day on", () => {
  const start = Math.floor(now / DAY) * DAY - 4 * DAY + 14 * H; // where the answer's own line begins
  const first = TL.askUpTo(start), held = [{ before: first, from: first - 9 * DAY }];
  expect(first % DAY).toBe(0);
  expect(first).toBeGreaterThan(start);
  expect(first + DAY).toBeLessThan(now); // closed, with the day after it
  expect(plain(TL.strip([], start, start - WEEK))).toEqual({ got: [], open: start });
  // One question holds the whole first step, and one more each further step.
  expect(TL.strip(held, start, start - WEEK).open).toBeNull();
  const two = TL.strip(held, start, start - 2 * WEEK).open;
  expect(two).toBe(first - 9 * DAY);
  expect(TL.askUpTo(two)).toBe(two);
  held.push({ before: two, from: two - 9 * DAY });
  const { got, open } = TL.strip(held, start, start - 2 * WEEK);
  expect([open, got.map((g: any) => [g.s.from, g.until])]).toEqual([null, [[two - 9 * DAY, two], [two, first]]]);
  // At a day's start the answer's own line begins on the very edge.
  expect(TL.askUpTo(first)).toBe(first);
});

test("an earlier view says nothing of what is ahead, and shows every reset once", async () => {
  const answer = JSON.parse(await saturdayAnswer("usual")), l = answer.cards[0].limits[0], reset = l.past_resets[0].t;
  const older = { from: reset - 2 * DAY, until: reset + H, past: [{ kind: "read", pts: [[reset - 2 * DAY, 90], [reset, 20], [reset, 70], [reset + H, 69]] }],
    past_resets: [{ account: "x", t: reset, gain: 50, used_saved: false }] };
  const seen = plain(TL.pastOnly(l, [older]));
  expect([seen.future, seen.resets, seen.burn, seen.empty_at, seen.unused_at_reset, seen.hold]).toEqual([[], [], null, null, null, null]);
  expect(seen.past_resets.filter((r: any) => r.t === reset).length).toBe(1);
  expect(plain(TL.moments(seen, now))).toEqual([]);
  expect(seen.left).toBe(l.left);
});

test("an earlier answer that is half there, for other days or carries an address is refused whole", () => {
  const before = now - now % DAY - 2 * DAY, part = (id: string) => ({ id, past: [{ kind: "read", pts: [[before - DAY, 50]] }], past_resets: [{ account: "x", t: before - DAY, gain: 40, used_saved: false }] });
  const good = () => ({ before, from: before - 9 * DAY, oldest: before - 20 * DAY as number | null, cards: [{ provider: "claude", limits: [part("weekly"), part("fable")] }, { provider: "codex", limits: [part("weekly")] },
    { provider: "grok", limits: [part("weekly")] }, { provider: "antigravity", limits: [part("gemini"), part("other")] }] as any[] });
  expect(plain(TL.usableEarlier(good(), before)).cards.antigravity.other.past[0].pts).toEqual([[before - DAY, 50]]);
  expect(TL.usableEarlier({ ...good(), oldest: null }, before).oldest).toBeNull();
  const damage: Record<string, (b: any) => void> = {
    "other days": (b) => { b.before -= DAY; }, "too few days": (b) => { b.from = before - 6 * DAY; }, "no oldest day": (b) => { delete b.oldest; }, "a card missing": (b) => { b.cards.pop(); },
    "a limit missing": (b) => { b.cards[0].limits.pop(); }, "a level as a word": (b) => { b.cards[1].limits[0].past[0].pts[0][1] = "50"; }, "an address": (b) => { b.cards[1].limits[0].past_resets[0].account = "someone@example.com"; } };
  expect(Object.keys(damage).filter((name) => { const b = good(); damage[name]!(b); return TL.usableEarlier(b, before) !== null; })).toEqual([]);
  for (const bad of [null, {}, { error: "Invalid before" }]) expect(TL.usableEarlier(bad, before)).toBeNull();
  // Which meter it is of counts against the cards only where both name one: a server of before names none.
  const of = (meter?: string) => { const b = good(); if (meter) b.cards[1].limits[0].meter = meter; return TL.usableEarlier(b, before); };
  const cards = (meter: string) => ({ claude: { meter: "," }, codex: { meter }, grok: { meter: "" }, antigravity: { meter: "," } });
  expect([TL.sameMeter(cards("codex 7d"), of("codex 7d")), TL.sameMeter(cards("codex 7d"), of()), TL.sameMeter(cards(""), of("codex 7d")), TL.sameMeter(cards("codex 5h"), of("codex 7d"))]).toEqual([true, true, true, false]);
  expect("meter" in of().cards.codex.weekly).toBe(false);
});

test("an earlier limit that could not be read says up to when; the others keep their line", () => {
  const before = now - now % DAY - 2 * DAY, line = { past: [{ kind: "read", pts: [[before - DAY, 50], [before, 40]] }], past_resets: [] };
  const own = { ...line, capacity: 100, left: 30, past: [{ kind: "read", pts: [[before, 40], [now, 30]] }] };
  const lost = plain(TL.pastOnly(own, [{ past: null, past_resets: [], from: before - 9 * DAY, until: before }]));
  expect([lost.lost, lost.past.flatMap((q: any) => q.pts)[0]]).toEqual([before, [before, 40]]);
  expect(plain(TL.pastOnly(own, [{ ...line, from: before - 9 * DAY, until: before }])).lost).toBeNull();
});

test("the furthest step back holds the oldest reading; other accounts are told by who they are, not how many", () => {
  for (const [days, steps] of [[3, 0], [5, 1], [11, 1], [11.1, 2], [33, 5]] as const) {
    expect([days, TL.furthest(now, now - days * DAY)]).toEqual([days, steps]);
    expect(TL.windowAt(now, steps).from).toBeLessThanOrEqual(now - days * DAY);
  }
  expect(TL.furthest(now, -Infinity)).toBe(Infinity); // not known yet
  expect(TL.furthest(now, Infinity)).toBe(0); // no reading at all
  const answer = (handle: string | undefined, accounts = 1) => ({ cards: [{ provider: "codex", accounts, limits: [{ capacity: 100 * accounts }], who: handle === undefined ? {} : { codex: { handle } } }] });
  const same = (a: any, b: any) => TL.samePools(TL.poolsOf(a), TL.poolsOf(b));
  expect([same(answer("c"), answer("c")), same(answer("c"), answer(undefined)), same(answer(undefined), answer("c"))]).toEqual([true, true, true]);
  expect([same(answer("c"), answer("e")), same(answer("c"), answer("c", 2))]).toEqual([false, false]);
  const on = (meter?: string) => { const a = answer("c"); (a.cards[0]!.limits[0] as any).meter = meter; return a; };
  expect([same(on("codex 7d"), on("codex 7d")), same(on("codex 7d"), on()), same(on(), on("codex 5h")), same(on("codex 7d"), on("codex 5h"))]).toEqual([true, true, true, false]);
  expect([2, 4].map((d) => TL.goodFor({ before: now - d * DAY }, now) / 60_000)).toEqual([10, 1440]);
});
