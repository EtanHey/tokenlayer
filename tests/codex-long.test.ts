import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dailyCodexLong, longThreads, repoFolder, report, type Beat, type Thread } from "../src/modelcheck/codex-long";
import { FIXTURE_HOME, recentDay } from "./support/recent-day";

const MIN = 60_000, HOUR = 60 * MIN;
const clock = (d: Date) => d.toLocaleTimeString("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" });
/** 07:30 in Israel on a recent day, in winter or summer time. */
const due = [4, 5].map(h => new Date(`${recentDay(1)}T0${h}:30:00Z`)).find(d => clock(d) === "07:30")!;
const now = due.getTime();

/** A model call every `step` minutes over `minutes`, the last one `endAgo` minutes before now. */
const steady = (minutes: number, endAgo = 30, step = 5) =>
  Array.from({ length: minutes / step + 1 }, (_, i) => now - (endAgo + minutes - i * step) * MIN);
let id = 0;
const thread = (turns: number, calls: number[], extra: Partial<Thread> = {}): Thread => ({
  machine: "m4", path: `${FIXTURE_HOME}/.codex/sessions/rollout-x-${String(++id).padStart(8, "0")}-0000-7000-8000-000000000000.jsonl`,
  cwd: `${FIXTURE_HOME}/Gits/golems`, model: "gpt-6.3-astra", effort: "medium", turns, calls, ...extra,
});
const beats: Beat[] = [{ machine: "m1", last_ok: now - MIN }, { machine: "m4", last_ok: now - MIN }];

test("41 turns in 10 minutes is listed; 40 is not", () => {
  expect(longThreads([thread(41, steady(10))], due)).toHaveLength(1);
  expect(longThreads([thread(40, steady(10))], due)).toHaveLength(0);
});

test("2 h 05 min of steady work is listed; exactly 2 hours is not", () => {
  expect(longThreads([thread(1, steady(125))], due)).toMatchObject([{ workMs: 125 * MIN }]);
  expect(longThreads([thread(1, steady(120))], due)).toHaveLength(0);
});

test("two 50-minute stretches with a night between are not a long thread", () => {
  expect(longThreads([thread(2, [...steady(50, 11 * 60), ...steady(50)])], due)).toHaveLength(0);
});

test("a gap of 30 minutes is work, a longer one is left out", () => {
  expect(longThreads([thread(1, steady(150, 30, 30))], due)).toMatchObject([{ workMs: 150 * MIN }]);
  expect(longThreads([thread(41, steady(155, 30, 31))], due)).toMatchObject([{ workMs: 0 }]);
});

test("a thread whose last call was 25 hours ago is not listed", () => {
  expect(longThreads([thread(90, steady(300, 25 * 60))], due)).toHaveLength(0);
  expect(longThreads([thread(90, steady(300, 23 * 60))], due)).toHaveLength(1);
});

test("the post: heading, longest first, Mac, repo folder, model, effort, turns, hours, start, end and short id only", () => {
  const post = report([
    thread(41, steady(10), { path: `${FIXTURE_HOME}/.codex/sessions/rollout-x-aaaaaaaa-0000-7000-8000-000000000000.jsonl` }),
    thread(7, steady(125), { machine: "m1", effort: "high", cwd: `${FIXTURE_HOME}/.t3/worktrees/Gits/t3-1-2/voicelayer/src`,
      path: `${FIXTURE_HOME}/.codex/sessions/rollout-x-bbbbbbbb-0000-7000-8000-000000000000.jsonl` }),
  ], beats, due);
  const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { timeZone: "Asia/Jerusalem", day: "numeric", month: "short" });
  const weekday = due.toLocaleDateString("en-GB", { timeZone: "Asia/Jerusalem", weekday: "short" });
  expect(post.split("\n")).toEqual([
    `### tokenlayer-codex-long -> @orc (07:30 IST ${weekday}) 2 Codex threads past 40 turns or 2 hours in the last day`,
    `- M1, voicelayer, gpt-6.3-astra high, 7 turns, 2 h 05 min, ${day(now)} 04:55 to ${day(now)} 07:00, id bbbbbbbb`,
    `- M4, golems, gpt-6.3-astra medium, 41 turns, 0 h 10 min, ${day(now)} 06:50 to ${day(now)} 07:00, id aaaaaaaa`,
  ]);
  expect(post).not.toMatch(/Users|\.jsonl|\.codex/);
});

test("at most 15 lines, then the count of the rest", () => {
  const post = report(Array.from({ length: 18 }, (_, i) => thread(41 + i, steady(10))), beats, due);
  expect(post.match(/^- /gm)).toHaveLength(15);
  expect(post).toContain(") 18 Codex threads");
  expect(post.endsWith("\nand 3 more")).toBe(true);
});

test("nothing over the limit posts the heading with 0 and nothing else", () => {
  expect(report([thread(3, steady(10))], beats, due)).toMatch(/^### tokenlayer-codex-long -> @orc \(07:30 IST \w{3}\) 0 Codex threads past 40 turns or 2 hours in the last day$/);
});

test("a Mac without fresh data is named, not counted as clean", () => {
  const stale = (m4: Beat[]) => report([], [beats[0]!, ...m4], due);
  expect(stale([{ machine: "m4", last_ok: now - 119 * MIN }])).not.toContain("\n");
  expect(stale([{ machine: "m4", last_ok: now - 3 * HOUR }])).toMatch(/\n- M4: no fresh data since \d+ \w+ 04:30, so its threads may be missing here$/);
  expect(stale([])).toMatch(/\n- M4: no fresh data at all, so its threads may be missing here$/);
});

test("folder names only", () => {
  expect(repoFolder(`${FIXTURE_HOME}/Gits/golems/skills`)).toBe("golems");
  expect(repoFolder(`${FIXTURE_HOME}/.t3/worktrees/Gits/t3-1-2/tokenlayer`)).toBe("tokenlayer");
  expect(repoFolder(`${FIXTURE_HOME}/.t3/worktrees/golems/some-branch`)).toBe("golems");
  expect(repoFolder(`${FIXTURE_HOME}/Documents/private`)).toBe("other folder");
  expect(repoFolder("")).toBe("unknown folder");
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "codex-long-"));
  const inbox = join(dir, "inbox"), logs: string[] = [];
  let reads = 0;
  const o = {
    inbox, state: join(dir, "state"), now: due, log: (line: string) => { logs.push(line); },
    read: async () => { reads++; return { threads: [thread(41, steady(10))], beats }; },
  };
  return { o, dir, logs, reads: () => reads, posts: () => existsSync(inbox) ? readFileSync(inbox, "utf8").match(/^### /gm)?.length ?? 0 : 0,
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }) };
}

test("posts once a day, at the first run from 07:30 Israel time", async () => {
  using f = fixture();
  await dailyCodexLong({ ...f.o, now: new Date(now - MIN) });
  expect([f.posts(), f.reads()]).toEqual([0, 0]);
  await dailyCodexLong(f.o);
  await dailyCodexLong({ ...f.o, now: new Date(now + 15 * MIN) });
  await dailyCodexLong({ ...f.o, now: new Date(now + 16 * HOUR) });
  expect([f.posts(), f.reads()]).toEqual([1, 1]);
  await dailyCodexLong({ ...f.o, now: new Date(now + 25 * HOUR) });
  expect(f.posts()).toBe(2);
});

test("a failed read never throws and is retried on the next run", async () => {
  using f = fixture();
  await dailyCodexLong({ ...f.o, read: async () => { throw Error("store down"); } });
  expect(f.posts()).toBe(0);
  expect(f.logs.at(-1)).toContain("store down");
  await dailyCodexLong({ ...f.o, now: new Date(now + 15 * MIN) });
  expect(f.posts()).toBe(1);
});

test("a failed post is not marked done, and an unwritable state never repeats a post", async () => {
  using f = fixture();
  await dailyCodexLong({ ...f.o, inbox: join(f.dir, "missing", "inbox") });
  await dailyCodexLong(f.o);
  expect(f.posts()).toBe(1);
  using g = fixture();
  mkdirSync(g.o.state);
  chmodSync(g.o.state, 0o500);
  await dailyCodexLong(g.o);
  await dailyCodexLong(g.o);
  expect(g.posts()).toBe(0);
  chmodSync(g.o.state, 0o700);
});

test("the model check runs it, and its failure leaves the exit code alone", () => {
  using f = fixture();
  // No hub key, no git, a dead proxy and a dead store: the check itself ends 2 without leaving this machine.
  const dead = "http://127.0.0.1:1";
  const run = Bun.spawnSync([process.execPath, "src/modelcheck/main.ts", "--inbox", f.o.inbox, "--state", f.o.state], {
    env: { HOME: f.dir, PATH: f.dir, HTTPS_PROXY: dead, https_proxy: dead, CLICKHOUSE_URL: dead },
  });
  expect(run.stdout.toString()).toMatch(/^codex long threads: /m);
  expect(run.exitCode).toBe(2);
});
