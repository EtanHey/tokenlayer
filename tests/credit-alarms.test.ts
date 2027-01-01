import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { creditAlarms } from "../src/modelcheck/api-credits";
import { creditPost } from "../src/modelcheck/main";

const DAY = 86_400_000, now = Math.floor(Date.now() / 1000) * 1000, iso = (ms: number) => new Date(ms).toISOString();
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const say = (ms: number, o: Intl.DateTimeFormatOptions) => new Date(ms).toLocaleString("en-GB", { timeZone: "Asia/Jerusalem", ...o });
const day = (ms: number) => `${say(ms, { weekday: "short" })} ${say(ms, { day: "numeric" })} ${say(ms, { month: "long" }).slice(0, 3)}, ${say(ms, { hour: "2-digit", minute: "2-digit" })}`;

/** One credit of $200 that began five days ago and ends in twenty, unless said otherwise. */
function mac(credits: object[], spent: object[] = [], ends: object[] = []) {
  const root = mkdtempSync(join(tmpdir(), "credit-alarms-")), inbox = join(root, "inbox.md"), state = join(root, "state"), path = join(root, "vendors-m4.json"), log: string[] = [];
  dirs.push(root);
  const send = (c = credits, s = spent, at = now) => writeFileSync(path, JSON.stringify({ vendors: {}, api: { observed_at: iso(at), first: null, spent: s, ends,
    credits: c.map(x => ({ id: "a", service: "OpenAI", account: "harbor", files: ["a.env"], usd: 200, granted: iso(now - 5 * DAY), expires: iso(now + 20 * DAY), ...x })) } }));
  send();
  const posts = () => existsSync(inbox) ? readFileSync(inbox, "utf8").split("\n").filter(Boolean) : [];
  return { inbox, state, path, log, send, posts, run: async (at = now) => {
    const before = posts().length, o = { inbox, state, now: new Date(at) };
    await creditAlarms({ ...o, log: m => log.push(m), path, dir: join(root, "spend"), post: creditPost(o) });
    return posts().slice(before).map(p => p.replace(/^### hub-modelcheck -> @orc @t3code-lead \(\d\d:\d\d IST\) API CREDIT: /, ""));
  } };
}
const spend = (usd: number, o: object = {}) => ({ from: iso(now - 5 * DAY), file: "a.env", purpose: "tests", usd, ...o });

test("more than half left seven days before the end: one line, once, also after a restart and with the clock put back", async () => {
  const end = now + 20 * DAY, m = mac([{}], [spend(50)]);
  expect(await m.run(end - 7 * DAY - 1)).toEqual([]);
  m.send(undefined, undefined, end - 7 * DAY);
  expect(await m.run(end - 7 * DAY)).toEqual([`OpenAI (harbor) has $150 of $200 left, and it is lost on ${day(end)}.`]);
  // Every run is a new process with nothing but its files.
  expect(await m.run(end - 7 * DAY)).toEqual([]);
  expect(await m.run(end - DAY)).toEqual([]);
  expect(await m.run(end - 8 * DAY)).toEqual([]);
  expect(await m.run(end)).toEqual([]);
});

test("half or less left is no alarm; an unmeasured request says at least", async () => {
  const soon = { expires: iso(now + 3 * DAY) };
  expect(await mac([soon], [spend(100)]).run()).toEqual([]);
  expect(await mac([soon], [spend(99, { loose: true })]).run()).toEqual([expect.stringContaining("has at least $101 of $200 left")]);
});

test("nothing spent for seven days, at the exact second", async () => {
  const granted = now - 7 * DAY, text = `OpenAI (harbor) has had $200 since ${day(granted)} and nothing was spent from it. It ends ${day(now + 20 * DAY)}.`;
  const m = mac([{ granted: iso(granted) }]);
  m.send(undefined, undefined, now - 1000);
  expect(await m.run(now - 1000)).toEqual([]);
  m.send();
  expect(await m.run(now)).toEqual([text]);
  expect(await mac([{ granted: iso(granted) }], [spend(0.01, { from: iso(granted) })]).run()).toEqual([]);
  expect(await mac([{ granted: iso(granted), before: { usd: 3, at: iso(now) } }]).run()).toEqual([]);
});

test("a key that ends within seven days or has ended, once for both its credits; its next end is a new thing", async () => {
  const two = [{}, { id: "b", account: null }], at = (ms: number | null) => [{ file: "a.env", expires: ms === null ? null : iso(ms) }];
  expect(await mac(two, [], at(now + 7 * DAY + 1)).run()).toEqual([]);
  expect(await mac(two, [], at(null)).run()).toEqual([]);
  expect(await mac(two, [], at(now + 7 * DAY)).run()).toEqual([`the key a.env of OpenAI (harbor) ends ${day(now + 7 * DAY)}.`]);
  const m = mac(two, [], at(now - DAY));
  expect(await m.run()).toEqual([`the key a.env of OpenAI (harbor) ended ${day(now - DAY)}.`]);
  expect(await m.run()).toEqual([]);
  expect(await mac([{ files: ["a.env", "b.env"] }], [], [...at(now - DAY), { file: "b.env", expires: iso(now + DAY) }]).run()).toHaveLength(2);
});

test("the alarm goes by the key's date alone, whatever the list says of its state", async () => {
  for (const expires of [iso(now - DAY), iso(now + 3 * DAY), iso(now + 8 * DAY), null]) {
    const posts = (state?: string) => mac([{}], [spend(150)], [{ file: "a.env", expires, state }]).run(), plain = await posts();
    expect(plain).toHaveLength(expires && Date.parse(expires) < now + 7 * DAY ? 1 : 0);
    for (const state of ["ended", "missing"]) expect(await posts(state)).toEqual(plain);
  }
});

test("this Mac's clock put back before the count: nothing is posted", async () => {
  const m = mac([{ expires: iso(now + DAY) }]);
  expect(await m.run(now - 60_001)).toEqual([]);
  expect(m.log).toEqual(["api credits: the count is from later than this clock: nothing checked"]);
  expect(await m.run(now - 60_000)).toHaveLength(1);
});

test("a sleeping M4 does not silence the alarm, which then says from when its count is", async () => {
  const m = mac([{ expires: iso(now + 3 * DAY) }]);
  m.send(undefined, undefined, now - DAY);
  expect(await m.run()).toEqual([`OpenAI (harbor) has $200 of $200 left, and it is lost on ${day(now + 3 * DAY)}. The M4's count is from ${day(now - DAY)}.`]);
});

test("a post that fails is not marked; a mark that fails is not posted", async () => {
  const m = mac([{ expires: iso(now + DAY) }]);
  mkdirSync(m.inbox);
  await creditAlarms({ state: m.state, now: new Date(now), log: t => m.log.push(t), path: m.path, dir: m.state, post: creditPost({ inbox: m.inbox, state: m.state, now: new Date(now) }) });
  expect(m.log.at(-1)).toContain("failed (EISDIR), next run tries again");
  rmSync(m.inbox, { recursive: true });
  expect(await m.run()).toHaveLength(1);
  rmSync(join(m.state, "api-credits-posted"));
  mkdirSync(join(m.state, "api-credits-posted"));
  expect(await m.run()).toEqual([]);
});

test("no credits typed in, and a broken file: no post and no error", async () => {
  const m = mac([]);
  writeFileSync(m.path, JSON.stringify({ vendors: {} }));
  expect(await m.run()).toEqual([]);
  writeFileSync(m.path, "{");
  expect(await m.run()).toEqual([]);
  rmSync(m.path);
  expect(await m.run()).toEqual([]);
  expect(m.log).toEqual(["api credits: none typed in", "api credits: failed (unusable data), next run tries again", "api credits: none typed in"]);
});

test("exactly half left of a thousand small requests is not more than half; a cent more is", async () => {
  const many = (n: number) => Array.from({ length: n }, () => spend(0.1)), soon = { expires: iso(now + 3 * DAY) };
  expect(await mac([soon], many(1000)).run()).toEqual([]);
  expect(await mac([soon], [spend(99.99)]).run()).toHaveLength(1);
});

test("nothing spent is said only from a fresh count that was made after the seven days", async () => {
  const granted = now - 7 * DAY - 300_000, m = mac([{ granted: iso(granted) }]);
  m.send(undefined, undefined, granted + 7 * DAY - 1000);
  expect(await m.run()).toEqual([]);
  m.send(undefined, undefined, granted + 7 * DAY);
  expect(await m.run(granted + 7 * DAY + 600_001)).toEqual([]);
  expect(await m.run(granted + 7 * DAY + 600_000)).toHaveLength(1);
});

test("nothing spent waits for this Mac's own clock too: a count may run ahead of it", async () => {
  const granted = now - 7 * DAY, m = mac([{ granted: iso(granted) }]);
  expect(await m.run(now - 30_000)).toEqual([]);
  expect(await m.run(now)).toHaveLength(1);
});

test("both limits go by the whole cents that were spent", async () => {
  const soon = { usd: 1.25, expires: iso(now + 3 * DAY) }, week = { granted: iso(now - 7 * DAY) }, first = { from: week.granted };
  expect(await mac([soon], [spend(0.625)]).run()).toEqual([]); // exactly half
  expect(await mac([soon], [spend(0.62)]).run()).toHaveLength(1);
  expect(await mac([week], [spend(0.004, first)]).run()).toHaveLength(1); // no cent
  expect(await mac([week], [spend(0.006, first)]).run()).toEqual([]);
  expect(await mac([week], [spend(0, { ...first, loose: true })]).run()).toEqual([]);
});
