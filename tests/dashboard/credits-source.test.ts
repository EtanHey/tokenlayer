import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { creditsSource } from "../../src/dashboard/credits-source";
import { keyEnds } from "../../src/usage/api-credits";
import { limitsDashboard } from "./fixtures/limits";

const H = 3_600_000, DAY = 24 * H, now = Date.now(), iso = (ms: number) => new Date(ms).toISOString();
const dirs: string[] = [];
afterEach(() => { setSystemTime(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const credit = (o: object = {}) => ({ id: "a", service: "OpenAI", account: "harbor", files: ["a.env"], usd: 200, granted: iso(now - 10 * DAY), expires: iso(now + 10 * DAY), ...o });
const block = (o: object = {}) => ({ observed_at: iso(now - 30_000), first: iso(now - 9 * DAY), ends: [], spent: [{ from: iso(now - 10 * DAY), file: "a.env", purpose: "tests", usd: 20 }], credits: [credit()], ...o });
function macs(api?: object) {
  const dir = mkdtempSync(join(tmpdir(), "credits-source-")), path = join(dir, "vendors-m4.json"), spend = join(dir, "spend");
  dirs.push(dir);
  const sent = (value?: object) => writeFileSync(path, JSON.stringify({ observed_at: iso(now), vendors: {}, ...(value && { api: value }) }));
  const own = (...usd: number[]) => {
    mkdirSync(spend, { recursive: true });
    writeFileSync(join(spend, `api-${iso(now - 1000).slice(0, 7)}.jsonl`), usd.map((u, i) =>
      JSON.stringify({ time: iso(now - 1000), key_file: "a.env", purpose: "p" + i, usd: u }) + "\n").join(""));
  };
  sent(api);
  return { path, sent, own, source: creditsSource(path, spend) };
}

test("the M4's count and this Mac's own requests make one number", async () => {
  const m = macs(block());
  expect((await m.source(now))!.credits[0]).toMatchObject({ left: 180, loose: false, since: iso(now - 9 * DAY), before: 0, spent: [{ purpose: "tests", usd: 20 }] });
  m.own(5);
  expect((await m.source(now))!.credits[0]).toMatchObject({ left: 175, spent: [{ purpose: "tests", usd: 20 }, { purpose: "p0", usd: 5 }] });
  m.own(9, 8, 7, 6, 5, 4);
  expect((await m.source(now))!.credits[0]!.spent.map(s => [s.purpose, s.usd])).toEqual([["tests", 20], ["p0", 9], ["p1", 8], ["p2", 7], ["p3", 6], ["Other", 9]]);
});

test("no credits on the M4, or none that runs: nothing is said", async () => {
  const m = macs();
  expect(await m.source(now)).toBeUndefined();
  rmSync(m.path);
  expect(await m.source(now)).toBeUndefined();
  const ended = macs(block());
  expect(await ended.source(now + 10 * DAY - 1)).toBeDefined();
  expect(await ended.source(now + 10 * DAY)).toBeUndefined();
  ended.sent();
  expect(await ended.source(now)).toBeUndefined();
});

test("a sleeping M4 and a damaged file leave the last good numbers, marked as old", async () => {
  const m = macs(block());
  expect((await m.source(now))!.old).toBe(false);
  expect((await m.source(now - 30_000 + 600_000))!.old).toBe(false);
  expect((await m.source(now - 30_000 + 600_001))!.old).toBe(true);
  for (const broken of ["{", JSON.stringify({ api: { ...block(), credits: "none" } })]) {
    writeFileSync(m.path, broken);
    expect(await m.source(now)).toMatchObject({ old: true, at: iso(now - 30_000), credits: [{ left: 180 }] });
  }
});

test("a key's end goes along only when it matters", async () => {
  const at = async (expires: string | null) => (await macs(block({ ends: [{ file: "a.env", expires }] })).source(now))!.credits[0]!;
  expect("ends" in await at(iso(now + 14 * DAY))).toBe(false);
  expect((await at(iso(now + 14 * DAY - 1))).ends).toBe(iso(now + 14 * DAY - 1));
  expect((await at(iso(now - DAY))).ends).toBe(iso(now - DAY));
  expect((await at(null)).ends).toBeNull();
});

test("a credit with two key files, one of them ended, is not said to have ended: the other one still pays", async () => {
  const ends = async (...own: [string, string][]) => (await macs(block({ credits: [credit({ files: ["a.env", "b.env"] })], ends: own.map(([file, expires]) => ({ file, expires })) })).source(now))!.credits[0]!;
  expect("ends" in await ends(["a.env", iso(now - DAY)])).toBe(false);
  expect((await ends(["a.env", iso(now - DAY)], ["b.env", iso(now + 5 * DAY)])).ends).toBe(iso(now + 5 * DAY));
  expect((await ends(["a.env", iso(now - DAY)], ["b.env", iso(now - 2 * DAY)])).ends).toBe(iso(now - DAY));
});

test("a credit of which no key works says so, with the date only when it is known; any other word of the keys' list says nothing", async () => {
  const list = (...keys: object[]) => keyEnds(JSON.stringify({ keys }), new Set(["a.env", "b.env"]));
  const said = async (files: string[], ...keys: object[]) => {
    const { ends, state } = (await macs(block({ credits: [credit({ files, expires: iso(now + 30 * DAY) })], ends: list(...keys) })).source(now))!.credits[0]!;
    return [ends, state];
  };
  const a = (expires: string, state?: unknown) => ({ file: "a.env", expires, state }), b = (expires: string, state?: unknown) => ({ file: "b.env", expires, state });
  const day = iso(now - DAY), later = iso(now + 5 * DAY);
  expect(await said(["a.env"], a(day, "expired"))).toEqual([day, "ended"]);
  expect(await said(["a.env"], a("unknown", "not made yet"))).toEqual([null, "missing"]);
  expect(await said(["a.env"], a("unknown", "expired"))).toEqual([null, "ended"]);
  // Ended before its date, or one that would never end: when it ended is not known.
  expect(await said(["a.env"], a(later, "expired"))).toEqual([null, "ended"]);
  expect(await said(["a.env"], a("none", "expired"))).toEqual([null, "ended"]);
  for (const word of [undefined, null, "", "active", "Expired", "ended", "missing", "constructor", 1, { a: 1 }, "someone@example.com"]) {
    expect(await said(["a.env"], a("unknown", word)), String(word)).toEqual([null, undefined]);
    expect(await said(["a.env"], a(later, word)), String(word)).toEqual([later, undefined]);
    expect(JSON.stringify(list(a(later, word)))).toBe(JSON.stringify([{ file: "a.env", expires: later }]));
  }
  // Two files: only when none works.
  const both = ["a.env", "b.env"];
  expect(await said(both, a("unknown", "expired"))).toEqual([undefined, undefined]);
  expect(await said(both, a("unknown", "expired"), b(later))).toEqual([later, undefined]);
  expect(await said(both, a("unknown", "expired"), b("unknown"))).toEqual([null, undefined]);
  expect(await said(both, a("unknown", "expired"), b("unknown", "not made yet"))).toEqual([null, "ended"]);
  // Nobody knows when the last one stopped: no date, in either order. One that never was made does not count there.
  expect(await said(both, a("unknown", "expired"), b(day))).toEqual([null, "ended"]);
  expect(await said(both, a(day, "expired"), b(later, "expired"))).toEqual([null, "ended"]);
  expect(await said(both, a(day, "expired"), b("unknown", "not made yet"))).toEqual([day, "ended"]);
});

test("a key that ends before its credit goes along however far away it is", async () => {
  const far = async (expires: number) => (await macs(block({ credits: [credit({ expires: iso(now + 30 * DAY) })], ends: [{ file: "a.env", expires: iso(expires) }] })).source(now))!.credits[0]!;
  expect((await far(now + 15 * DAY)).ends).toBe(iso(now + 15 * DAY));
  expect((await far(now + 30 * DAY - 1)).ends).toBe(iso(now + 30 * DAY - 1));
  expect("ends" in await far(now + 30 * DAY)).toBe(false);
});

test("a new block is never shown with the sums of the one before: both change when both were read", async () => {
  const m = macs(block()), dir = dirs.at(-1)!, name = `api-${iso(now - 1000).slice(0, 7)}.jsonl`;
  m.own(5);
  // A pipe for each of the two: of two readers that wait on one pipe, macOS may wake only one, and the other waits for good.
  const spends = [join(dir, "spend"), join(dir, "spend-cold")], months = spends.map(s => join(s, name));
  mkdirSync(spends[1]!);
  const source = creditsSource(m.path, spends[0], 200), cold = creditsSource(m.path, spends[1], 200);
  expect((await source(now))!.credits.map(c => [c.id, c.left])).toEqual([["a", 175]]);
  m.sent(block({ observed_at: iso(now), credits: [credit(), credit({ id: "b", files: ["b.env"] })] }));
  rmSync(months[0]!);
  expect(Bun.spawnSync(["/usr/bin/mkfifo", ...months]).exitCode).toBe(0);
  try {
    // The new credit would look full: its requests on this Mac are not known yet.
    expect(await source(now)).toMatchObject({ old: true, at: iso(now - 30_000), credits: [{ id: "a", left: 175 }] });
    expect((await source(now))!.credits).toHaveLength(1);
    expect(await cold(now)).toBeUndefined();
  } finally { await Bun.spawn(["/bin/sh", "-c", 'for pipe; do echo > "$pipe"; done', "sh", ...months]).exited; }
  for (const month of months) {
    rmSync(month);
    writeFileSync(month, JSON.stringify({ time: iso(now - 1000), key_file: "b.env", purpose: "tests", usd: 30 }) + "\n");
  }
  await Bun.sleep(50);
  for (const ask of [source, cold]) expect(await ask(now)).toMatchObject({ old: false, at: iso(now), credits: [{ id: "a", left: 180 }, { id: "b", left: 170 }] });
});

test("/api/limits has the part when a credit runs, and is otherwise the same byte for byte", async () => {
  const m = macs(block());
  setSystemTime(now);
  const text = async (o: object) => (await limitsDashboard(o).ask("/api/limits")).text();
  const plain = await text({});
  expect(await text({ apiCredits: async () => undefined })).toBe(plain);
  const { api, ...rest } = JSON.parse(await text({ apiCredits: m.source }));
  expect(JSON.stringify(rest)).toBe(plain);
  expect(api.credits).toHaveLength(1);
});

test("a file that never answers holds the page up once and for a moment only; the last good numbers stay, marked as old", async () => {
  const m = macs(block()), source = creditsSource(m.path, join(dirs.at(-1)!, "spend"), 200);
  expect((await source(now))!.old).toBe(false);
  rmSync(m.path);
  expect(Bun.spawnSync(["/usr/bin/mkfifo", m.path]).exitCode).toBe(0);
  const ask = async () => { const began = performance.now(), answer = await Promise.race([source(now), Bun.sleep(2000).then(() => null)]); return [answer?.old, answer?.credits[0]!.left, performance.now() - began] as const; };
  try {
    const first = await ask(), second = await ask();
    expect([first.slice(0, 2), second.slice(0, 2)]).toEqual([[true, 180], [true, 180]]);
    expect(first[2]).toBeLessThan(1500);
    // The same read is still on its way: it is not waited for again, and no second one is begun.
    expect(second[2]).toBeLessThan(150);
  } finally { await Bun.spawn(["/bin/sh", "-c", 'echo > "$0"', m.path]).exited; }
  rmSync(m.path);
  m.sent(block());
  await Bun.sleep(50);
  expect((await source(now))!.old).toBe(false);
});
