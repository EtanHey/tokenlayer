// What the model check says when it cannot read something, why, and when one miss is enough for an alarm.
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { hubTarget } from "../src/hubupdate/target";
import { sanitizeOutput } from "../src/lib/egress";
import { flockLock } from "../src/lib/flock";
import { check } from "../src/modelcheck/main";

const tag = "v0.1.18-nightly.20261221.10", older = "v0.1.18-nightly.20261221.9";
const key = "fixture-private-value";
const manifest = { currentModels: { claudeAgent: ["claude-opus-5-6"] }, providers: { claudeAgent: { models: [{ slug: "claude-opus-5-6" }] } } };
/** Everything a raw failure could carry and the alarm must not. */
const raw = "Command failed: git ls-remote https://hub.example/x Bearer " + key + " someone@example.com";
const reply = (status: number) => () => new Response(raw, { status });
const garbled = () => new Response("<html>" + raw);
const broken = (name: string): (() => Response) => () => { throw Object.assign(Error(raw), { name }); };

type Answers = Partial<Record<"models" | "accounts" | "latest" | "installed", () => Response | Promise<Response>>>;
const NEWEST = "the model list of the newest T3 nightly", INSTALLED = "the model list of the installed T3";
const HUB = "the hub's model list", ACCOUNTS = "the hub's accounts";

function fixture() {
  const dir = mkdtempSync(tmpdir() + "/modelcheck-why-");
  const target = hubTarget(dir);
  target.envFile = dir + "/fixture";
  writeFileSync(target.envFile, target.accessKeyVar + "=" + key + "\n" + target.mgmtKeyVar + "=" + key);
  const inbox = dir + "/inbox", state = dir + "/state", record = state + "/last-run-missed.json";
  // One clock for every run, so a test that crosses midnight stays on one day.
  const now = new Date();
  let log: string[] = [];
  const text = () => existsSync(inbox) ? readFileSync(inbox, "utf8") : "";
  /** One run of the real check. Returns its exit code, what it logged and what it added to the inbox. */
  const run = async (answers: Answers = {}, more: { now?: Date; installed?: () => string | undefined; state?: string; inbox?: string } = {}) => {
    log = [];
    const before = text().length;
    const code = await check({
      target, inbox, state, stored: dir + "/none", now, log: line => log.push(line), latest: () => tag, installed: () => older, ...more,
      get: async url => url.endsWith("/v1/models") ? answers.models?.() ?? Response.json({ data: [{ id: "claude-opus-5-6" }] })
        : url.endsWith("/credentials") ? answers.accounts?.() ?? Response.json({ files: [] })
        : (url.includes(tag) ? answers.latest : answers.installed)?.() ?? Response.json(manifest),
    });
    const out = { code, log: log.join("\n"), post: text().slice(before) };
    expect(out.log + out.post).not.toMatch(/Command failed|ls-remote|Bearer|hub\.example|@example|fixture-private|<html>/);
    return out;
  };
  return { dir, inbox, now, state, record, target, run,[Symbol.dispose]: () => rmSync(dir, { recursive: true }) };
}

const reasons: [string, () => Response, string][] = [
  ["an HTTP error", reply(503), "HTTP status 503"],
  ["a timeout", broken("TimeoutError"), "timed out after 20 s"],
  ["a refused connection", broken("TypeError"), "the connection failed"],
  ["a page instead of data", garbled, "an answer the check could not understand"],
  ["data of another shape", () => Response.json({ data: 5, files: 5 }), "an answer the check could not understand"],
];

test.each(reasons)("a hub read alarms at its first failure and says why: %s", async (_name, answer, why) => {
  for (const [part, name] of [["models", HUB], ["accounts", ACCOUNTS]] as const) {
    using f = fixture();
    expect((await f.run()).code).toBe(0);
    const miss = await f.run({ [part]: answer });
    expect(miss.code).toBe(2);
    expect(miss.post).toContain("IST) UNREADABLE: " + name + "\nCould not read " + name + " (hub): " + why + ".\n");
    expect(miss.log).toContain(name + " (hub): " + why);
    // Once a day.
    expect((await f.run({ [part]: answer })).post).toBe("");
  }
});

test.each(reasons)("a GitHub read alarms when the next run misses too, and says why: %s", async (_name, answer, why) => {
  for (const [part, name] of [["latest", NEWEST + " " + tag], ["installed", INSTALLED + " " + older]] as const) {
    using f = fixture();
    expect((await f.run()).code).toBe(0);
    const first = await f.run({ [part]: answer });
    expect(first.code).toBe(2);
    expect(first.post).toBe("");
    expect(first.log).toContain(part + " " + (part === "latest" ? tag : older) + " unreadable: " + name + " (manifest on GitHub): " + why + ".\n");
    expect(first.log).toContain(part + ": first miss, no alarm unless the next run misses it too");
    const second = await f.run({ [part]: answer });
    expect(second.code).toBe(2);
    expect(second.post).toContain("Could not read " + name + " (manifest on GitHub): " + why + ". The run before missed it too.\n");
    expect(second.log).not.toContain("first miss");
    expect((await f.run({ [part]: answer })).post).toBe("");
  }
});

const SHORT = 200, LONG = 30_000;
test("the errors of a real fetch give the same reasons", async () => {
  const forever = () => new Promise<Response>(() => {});
  using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async request => {
    const path = new URL(request.url).pathname;
    if (path === "/hangs") return forever();
    if (path === "/stalls") return new Response(new ReadableStream({ start: c => c.enqueue(new TextEncoder().encode("{")) }));
    // Slower than the short limit, like a busy Mac: only the time-out cases may run into a limit.
    await Bun.sleep(2 * SHORT);
    return path === "/moved" ? Response.redirect("/elsewhere", 302) : garbled();
  } });
  const ask = (url: string, limit: number) => () => fetch(url, { redirect: "error", signal: AbortSignal.timeout(limit) });
  for (const [url, why, limit] of [
    [server.url + "hangs", "timed out after 20 s", SHORT], [server.url + "stalls", "timed out after 20 s", SHORT],
    [server.url + "moved", "redirected to another address", LONG], [server.url + "page", "an answer the check could not understand", LONG],
    ["http://127.0.0.1:1/", "the connection failed", LONG],
  ] as const) {
    using f = fixture();
    expect((await f.run({ models: ask(url, limit) })).post).toContain(HUB + " (hub): " + why + ".\n");
  }
}, 2 * LONG);

test("a success between two misses clears the first one", async () => {
  using f = fixture();
  for (const latest of [undefined, reply(503), undefined, reply(503)]) expect((await f.run({ latest })).post).toBe("");
  expect((await f.run({ latest: reply(503) })).post).toContain("UNREADABLE");
});

test("each GitHub source has its own first miss, and a run that skips a source clears it", async () => {
  using f = fixture();
  await f.run();
  expect((await f.run({ latest: reply(503) })).post).toBe("");
  expect((await f.run({ installed: reply(503) })).post).toBe("");
  // No installed T3, and an installed one without a manifest, are answers, not misses.
  expect((await f.run({}, { installed: () => undefined })).code).toBe(0);
  expect((await f.run({ installed: reply(503) })).post).toBe("");
  expect((await f.run({ installed: reply(404) })).code).toBe(0);
  expect((await f.run({ installed: reply(503) })).post).toBe("");
});

test("a source that fails again the same day for another reason, or at another step, is not posted again", async () => {
  using f = fixture();
  await f.run();
  const day = f.state + "/" + f.now.toLocaleDateString("sv-SE", { timeZone: "Asia/Jerusalem" });
  const lines = (post: string) => post.trim().split("\n").map(line => line.replace(/^### .* IST\) /, ""));
  expect(lines((await f.run({ models: reply(500), latest: reply(503) })).post)).toEqual([
    "UNREADABLE: " + HUB, "Could not read " + HUB + " (hub): HTTP status 500."]);
  // The hub still fails, but it was posted already: this alarm is about the manifest alone, in its heading and its text.
  expect(lines((await f.run({ models: reply(500), latest: reply(503) })).post)).toEqual([
    "UNREADABLE: " + NEWEST + " " + tag, "Could not read " + NEWEST + " " + tag + " (manifest on GitHub): HTTP status 503. The run before missed it too."]);
  // The same words as before this wording, so an alarm posted by the older version today is not repeated either.
  expect(readFileSync(day, "utf8")).toBe("unreadable hub /v1/models\nunreadable latest\n");
  expect((await f.run({ models: garbled, latest: garbled })).post).toBe("");
});

test("a first GitHub miss stays out of an alarm about the hub", async () => {
  using f = fixture();
  await f.run();
  const miss = await f.run({ models: reply(500), latest: reply(503) });
  expect(miss.post).toContain("UNREADABLE: " + HUB + "\nCould not read " + HUB);
  expect(miss.post).not.toContain("nightly");
});

const MIN = 60_000;
const clock = (at: number) => new Date(at).toLocaleTimeString("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" });
/** The next moment at which it is `time` in Israel. */
function next(time: string) {
  let at = new Date().setUTCSeconds(0, 0);
  do at += MIN; while (clock(at) !== time);
  return at;
}

test("a miss before midnight counts for the run after it, and every day has its own alarm", async () => {
  using f = fixture();
  const midnight = next("00:00"), at = (minutes: number) => ({ now: new Date(midnight + minutes * MIN) });
  await f.run({}, at(-30));
  expect((await f.run({ latest: reply(503) }, at(-15))).post).toBe("");
  expect((await f.run({ latest: reply(503) }, at(0))).post).toContain("(00:00 IST) UNREADABLE");
  expect((await f.run({ latest: reply(503) }, at(15))).post).toBe("");
  // 25 hours on is the next day, also when the clocks change.
  expect((await f.run({ latest: reply(503) }, at(25 * 60))).post).toContain("UNREADABLE");
});

const NO_RECORD = " There is no usable record of the run before, so one miss is enough.";
test.each<[string, (record: string) => void]>([
  ["lost", record => rmSync(record)],
  ["empty", record => writeFileSync(record, "")],
  ["cut short", record => writeFileSync(record, '["lat')],
  ["not a list", record => writeFileSync(record, '{"missed":0}')],
  ["naming no known source", record => writeFileSync(record, '["lates"]')],
  ["a folder, which cannot be written either", record => { rmSync(record); mkdirSync(record); }],
])("a record of the last run that is %s never hides an alarm", async (_name, damage) => {
  using f = fixture();
  await f.run();
  damage(f.record);
  const miss = await f.run({ latest: reply(503) });
  expect(miss.code).toBe(2);
  expect(miss.post).toContain("HTTP status 503." + NO_RECORD + "\n");
});

test("a record that can be read but no longer written never hides an alarm", async () => {
  using f = fixture();
  await f.run();
  // The new record is written beside the old one first; a folder in its place stops that, also for root.
  mkdirSync(f.record + ".tmp");
  const miss = await f.run({ latest: reply(503) });
  expect(miss.post).toContain(NO_RECORD);
  expect(miss.log).not.toContain("first miss");
  // Nothing missed, but the next run would trust an old record: that is a failed state write.
  const fine = await f.run();
  expect([fine.code, fine.post]).toEqual([2, ""]);
  expect(fine.log).toContain("record of missed reads not written");
});

test("a post that fails neither loses the first miss of another source nor keeps one that is over", async () => {
  using f = fixture();
  await f.run();
  // No folder there, so nothing can be posted.
  const nowhere = { inbox: f.state + "/none/inbox" };
  const failed = await f.run({ models: reply(500), latest: reply(503) }, nowhere);
  expect([failed.code, failed.log.split("alarm or state write failed").length]).toEqual([2, 2]);
  await f.run({ models: reply(500) }, nowhere);
  expect((await f.run({ latest: reply(503) })).post).toBe("");
  await f.run({ models: reply(500), latest: reply(503) }, nowhere);
  expect((await f.run({ latest: reply(503) })).post).toContain("HTTP status 503. The run before missed it too.\n");
});

test("a model gap that cannot be posted is a failed run, not a found gap", async () => {
  using f = fixture();
  await f.run();
  const gap = { models: () => Response.json({ data: [{ id: "claude-other" }] }) };
  expect((await f.run(gap, { inbox: f.state + "/none/inbox" })).code).toBe(2);
  expect((await f.run(gap)).code).toBe(1);
});

test("a post that cannot be marked as posted is the only one of its run, so a broken state folder does not repeat every alarm", async () => {
  using f = fixture();
  await f.run();
  symlinkSync(f.state + "/none/day", f.state + "/" + f.now.toLocaleDateString("sv-SE", { timeZone: "Asia/Jerusalem" }));
  const both = await f.run({ models: () => Response.json({ data: [{ id: "claude-other" }] }) }, { installed: () => "v0.1.18" });
  expect([both.code, both.post.split("### ").length]).toEqual([2, 2]);
  expect(both.log).toContain("missing claude-opus-5-6");
});

test("without a key on this Mac the hub is not asked, and the alarm says that", async () => {
  using f = fixture();
  await f.run();
  writeFileSync(f.target.envFile, "");
  const miss = await f.run({ models: () => { throw Error("asked"); }, accounts: () => { throw Error("asked"); } });
  for (const name of [HUB, ACCOUNTS]) expect(miss.post).toContain("Could not read " + name + " (hub): no key for the hub on this Mac.\n");
});

test("the installed T3's own version is read on this Mac, so its first miss alarms", async () => {
  for (const [installed, why] of [[() => { throw Error(raw); }, "an answer the check could not understand"], [() => "v0.1.18", "not a nightly version"]] as const) {
    using f = fixture();
    await f.run();
    const miss = await f.run({}, { installed });
    expect(miss.post).toContain("Could not read the version of the installed T3 (installed app): " + why + ".\n");
  }
});

test("account entries the check cannot understand are counted", async () => {
  using f = fixture();
  await f.run();
  const miss = await f.run({ accounts: () => Response.json({ files: [null, { id: 5 }, { id: "a", provider: "codex" }] }) });
  expect(miss.post).toContain("Could not read " + ACCOUNTS + " (hub): 2 of 3 entries the check could not understand.\n");
});

/** The real job, with a stand-in `git` first on PATH. No hub key and a dead proxy, so nothing leaves this machine. */
function jobs(clickhouse = "http://127.0.0.1:1") {
  const dir = mkdtempSync(tmpdir() + "/modelcheck-job-"), inbox = dir + "/inbox", state = dir + "/state", dead = "http://127.0.0.1:1";
  mkdirSync(state);
  let count = 0;
  const started: Bun.Subprocess[] = [];
  /** One end of a named pipe. Only `other` and its git open the other end, so when that run is over this end stops too, instead of waiting for ever. */
  const end = (command: string[], other: { run: Bun.Subprocess }) => {
    const run = Bun.spawn(command);
    started.push(run);
    void other.run.exited.then(() => Bun.sleep(10_000)).then(() => run.kill());
    return run;
  };
  const read = (pipe: string, from: { run: Bun.Subprocess }) => new Response(end(["/bin/cat", pipe], from).stdout).text();
  const open = (pipe: string, to: { run: Bun.Subprocess }) => end(["/bin/sh", "-c", "echo go > '" + pipe + "'"], to).exited;
  const launch = (git: string | undefined, args: string[], preload: string[] = []) => {
    const path = dir + "/bin" + count++;
    mkdirSync(path);
    if (git !== undefined) { writeFileSync(path + "/git", "#!/bin/sh\n" + git); chmodSync(path + "/git", 0o755); }
    const run = Bun.spawn([process.execPath, ...preload, "src/modelcheck/main.ts", "--inbox", inbox, "--state", state, ...args], {
      env: { HOME: dir, PATH: path, HTTPS_PROXY: dead, https_proxy: dead, CLICKHOUSE_URL: clickhouse }, stdout: "pipe", stderr: "ignore",
    });
    started.push(run);
    return { run, done: new Response(run.stdout).text().then(async log => ({ code: await run.exited, log })) };
  };
  const start = (git: string | undefined, ...args: string[]) => launch(git, args);
  /** The same job with its clock standing at `at`, so a test depends neither on the hour nor on how long a run takes. `first` runs before the job. */
  const startAt = (at: number, git: string, first = "") => {
    const clock = dir + "/clock" + count + ".ts";
    writeFileSync(clock, `const Real = Date;
globalThis.Date = class extends Real {
  constructor(...given: []) { super(...(given.length ? given : [${at}]) as []); }
  static now() { return ${at}; }
} as DateConstructor;
${first}`);
    return launch(git, [], ["--preload", clock]);
  };
  return { dir, inbox, state, start, startAt, read, open, lock: state + "/run.lock", record: state + "/last-run-missed.json",
    post: () => existsSync(inbox) ? readFileSync(inbox, "utf8") : "",
    [Symbol.dispose]: () => { for (const run of started) run.kill("SIGKILL"); rmSync(dir, { recursive: true }); } };
}
async function job(git: string | undefined, ...args: string[]) {
  using j = jobs();
  return { ...await j.start(git, ...args).done, post: j.post() };
}

test("a run that finds another one at work checks, records and posts nothing, so their misses count one after the other", async () => {
  using j = jobs();
  writeFileSync(j.record, "[]");
  const entered = j.dir + "/entered", gate = j.dir + "/gate";
  expect(Bun.spawnSync(["/usr/bin/mkfifo", entered, gate]).exitCode).toBe(0);
  // The first run has read "nothing missed before" and stands in git until the gate opens. Both ends of a pipe wait for each other.
  const first = j.start("echo in > '" + entered + "'; read go < '" + gate + "'; exit 128");
  try {
    expect(await j.read(entered, first)).toBe("in\n");
    const second = await j.start("exit 128").done;
    expect(second).toEqual({ code: 2, log: "another run of the model check is at work: this one checked and posted nothing\n" });
    expect([readFileSync(j.record, "utf8"), j.post()]).toEqual(["[]", ""]);
  } finally {
    await j.open(gate, first);
  }
  expect((await first.done).log).toContain("latest: first miss, no alarm unless the next run misses it too");
  // The lock is free again, although its file stays.
  await j.start("exit 128").done;
  expect(j.post()).toContain("Could not read " + TAGS + "exit code 128. The run before missed it too.\n");
}, 60_000);

/** Waits for something another process does. The limit only ends a test that has failed. */
async function until(what: string, done: () => boolean) {
  for (const end = performance.now() + 20_000; !done(); await Bun.sleep(10)) if (performance.now() > end) throw Error("never happened: " + what);
}
/** Late enough in the day for the daily Codex list. */
const STARTED = next("15:02");
const since = (at: number) => new Date(at).toLocaleDateString("en-GB", { timeZone: "Asia/Jerusalem", day: "numeric", month: "short" }) + ", " + clock(at) + " IST";
const BUSY = "another run of the model check is at work: this one checked and posted nothing\n";
const skipRecheckDelay = "Bun.sleepSync = () => {};";

/** The post of a run that waits at `at` for a run that is stuck since STARTED. */
const stuckPost = (at: number, pid: number) => "\n### hub-modelcheck -> @orc @t3code-lead (" + clock(at) + " IST) STUCK: the model check\n"
  + "The model check has been stuck since " + since(STARTED) + ", and nothing was checked since: neither the models nor the hub's accounts.\n"
  + "Process " + pid + " on the Mac that runs this check is in the way. Once it has ended, the next run checks again.\n";

test("a run that is stuck for more than 30 minutes is posted once a day by the runs that wait for it, which check nothing themselves", async () => {
  using j = jobs();
  writeFileSync(j.record, "[]");
  const entered = j.dir + "/entered", gate = j.dir + "/gate";
  expect(Bun.spawnSync(["/usr/bin/mkfifo", entered, gate]).exitCode).toBe(0);
  const first = j.startAt(STARTED, "echo in > '" + entered + "'; read go < '" + gate + "'; exit 128");
  try {
    expect(await j.read(entered, first)).toBe("in\n");
    first.run.kill("SIGSTOP");
    const note = readFileSync(j.lock, "utf8"), wait = (minutes: number) => j.startAt(STARTED + minutes * MIN, "exit 128", skipRecheckDelay).done;
    expect(await wait(30)).toEqual({ code: 2, log: BUSY });
    expect(j.post()).toBe("");
    expect(await wait(31)).toEqual({ code: 2, log: BUSY + "it has been at work since " + since(STARTED) + ", so it is stuck: posted once a day\n" });
    const once = stuckPost(STARTED + 31 * MIN, first.run.pid);
    expect(j.post()).toBe(once);
    expect((await wait(46)).code).toBe(2);
    expect(j.post()).toBe(once);
    await wait(24 * 60);
    expect(j.post()).toBe(once + stuckPost(STARTED + 24 * 60 * MIN, first.run.pid));
    // The stuck run keeps its lock, and nothing was counted as missed.
    expect([readFileSync(j.lock, "utf8"), readFileSync(j.record, "utf8")]).toEqual([note, "[]"]);
  } finally {
    first.run.kill("SIGCONT");
    await j.open(gate, first);
  }
  expect((await first.done).log).toContain("latest: first miss, no alarm unless the next run misses it too");
}, 60_000);

test("a lock file that does not say who holds it and since when raises no alarm and does not stop the waiting run", async () => {
  using j = jobs();
  const release = flockLock(j.lock)!, long = new Date(STARTED - 600 * MIN).toISOString(), pid = process.pid;
  const wait = (note: string) => { writeFileSync(j.lock, note); return j.startAt(STARTED, "exit 128", skipRecheckDelay).done; };
  try {
    const gone = Bun.spawnSync(["/usr/bin/true"]).pid;
    for (const note of ["", '{"pid":' + pid + ',"at":"2026-12-', "null", "7", JSON.stringify({ pid }), JSON.stringify({ at: long }), JSON.stringify({ pid, at: 5 }),
      JSON.stringify({ pid, at: "2001" }), JSON.stringify({ pid: String(pid), at: long }), JSON.stringify({ pid: 0, at: long }), JSON.stringify({ pid: -1, at: long }),
      // The note of an earlier run: the holder has the lock already, but has not written its own note yet.
      JSON.stringify({ pid: gone, at: long })])
      expect({ note, ...await wait(note) }).toEqual({ note, code: 2, log: BUSY + "its lock file does not say since when: no alarm about it\n" });
    // The clock was set back since.
    expect((await wait(JSON.stringify({ pid, at: new Date(STARTED + 600 * MIN).toISOString() }))).log).toBe(BUSY);
    expect(j.post()).toBe("");
    // With a sound note the same wait does alarm, so the silence above has no other cause. Process 1 is another user's,
    // and the lock that keeps two waiting runs apart cannot be opened: neither may silence it.
    mkdirSync(j.state + "/stuck.lock");
    await wait(JSON.stringify({ pid: 1, at: long }));
    expect(j.post()).toContain("stuck since " + since(STARTED - 600 * MIN) + ",");
  } finally { release(); }
}, 60_000);

test("an alarm about a stuck run that cannot be written does not crash the waiting run", async () => {
  using j = jobs();
  mkdirSync(j.inbox);
  const release = flockLock(j.lock)!;
  try {
    writeFileSync(j.lock, JSON.stringify({ pid: process.pid, at: new Date(STARTED - 600 * MIN).toISOString() }));
    const { code, log } = await j.startAt(STARTED, "exit 128", skipRecheckDelay).done;
    expect(code).toBe(2);
    expect(log).toEndWith("alarm or state write failed\n");
  } finally { release(); }
}, 60_000);

test("two runs that wait at the same time post one alarm about the stuck run", async () => {
  using j = jobs();
  // The inbox is a pipe that nobody reads yet, so the first waiting run stands at its post.
  expect(Bun.spawnSync(["/usr/bin/mkfifo", j.inbox]).exitCode).toBe(0);
  const release = flockLock(j.lock)!;
  writeFileSync(j.lock, JSON.stringify({ pid: process.pid, at: new Date(STARTED).toISOString() }));
  const first = j.startAt(STARTED + 31 * MIN, "exit 128", skipRecheckDelay), turn = j.state + "/stuck.lock";
  try {
    await until("the first waiting run takes its turn", () => existsSync(turn) && readFileSync(turn, "utf8") !== "");
    const second = j.startAt(STARTED + 31 * MIN, "exit 128", skipRecheckDelay);
    expect((await Promise.race([second.done, Bun.sleep(20_000)]))?.code).toBe(2);
    expect(await j.read(j.inbox, first)).toBe(stuckPost(STARTED + 31 * MIN, process.pid));
    expect((await first.done).code).toBe(2);
  } finally { release(); }
}, 60_000);

test("a note that changes while the waiting run looks at it was an earlier run's: no alarm, and the day's alarm is not used up", async () => {
  using j = jobs();
  const release = flockLock(j.lock)!;
  // The number of an earlier run's process belongs to another program by now, here to this test.
  const note = (at: number) => JSON.stringify({ pid: process.pid, at: new Date(at).toISOString() }), old = note(STARTED - 600 * MIN);
  try {
    // The run that has just taken the lock writes its own note, or is still at it, exactly while the waiting run waits for its second look.
    for (const fresh of [note(STARTED), ""]) {
      writeFileSync(j.lock, old);
      const wait = j.startAt(STARTED, "exit 128", "Bun.sleepSync = () => require('node:fs').writeFileSync(" + JSON.stringify(j.lock) + ", " + JSON.stringify(fresh) + ");");
      expect(await wait.done).toEqual({ code: 2, log: BUSY });
      expect([j.post(), readFileSync(j.lock, "utf8")]).toEqual(["", fresh]);
    }
    writeFileSync(j.lock, old);
    await j.startAt(STARTED, "exit 128").done;
    expect(j.post()).toContain("stuck since " + since(STARTED - 600 * MIN) + ",");
  } finally { release(); }
}, 60_000);

test("the lock is held until the daily Codex list is posted, so two runs cannot both post it", async () => {
  const asked = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  let queries = 0;
  // Only the first query waits, and it is the first run's: a second run that got this far would post at once.
  using store = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async () => {
    if (!queries++) { asked.resolve(); await gate.promise; }
    return new Response("");
  } });
  using j = jobs(store.url.origin);
  const first = j.startAt(STARTED, "exit 128");
  try {
    await asked.promise;
    expect(await j.startAt(STARTED, "exit 128").done).toEqual({ code: 2, log: BUSY });
    expect(j.post()).not.toContain("tokenlayer-codex-long");
  } finally { gate.resolve(); }
  expect((await first.done).log).toEndWith("codex long threads: posted\n");
  expect(j.post().split("### tokenlayer-codex-long").length).toBe(2);
}, 60_000);

test.each([["cannot be read", 0], ["never answers", 5_000]] as const)("a credits file that %s neither stops the daily Codex list nor holds it up for long", async (how, wait) => {
  let asked = 0;
  using store = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { asked ||= performance.now(); return new Response(""); } });
  using j = jobs(store.url.origin);
  mkdirSync(j.dir + "/.config/tokenlayer", { recursive: true });
  const file = j.dir + "/.config/tokenlayer/vendors-m4.json";
  // A pipe that nobody writes to: reading it waits for ever.
  if (wait) expect(Bun.spawnSync(["/usr/bin/mkfifo", file]).exitCode).toBe(0); else writeFileSync(file, "{");
  const began = performance.now(), run = j.startAt(STARTED, "exit 128");
  const over = await Promise.race([run.done, Bun.sleep(25_000)]);
  expect(over?.log).toEndWith(`api credits: failed (${wait ? "TIMEOUT" : "unusable data"}), next run tries again\ncodex long threads: posted\n`);
  expect(over?.code).toBe(2);
  expect(asked - began).toBeLessThan(wait + 10_000);
  expect(j.post().split("### tokenlayer-codex-long").length).toBe(2);
  expect(j.post()).not.toContain("API CREDIT");
}, 60_000);

test("a run killed while it writes down a second miss has posted it already, and no later run posts it again", async () => {
  using f = fixture();
  using j = jobs();
  const held = j.record + ".tmp";
  // Both, because the job reads the installed T3 of the Mac it runs on, and a first miss of that one is written down before the post.
  writeFileSync(j.record, '["latest","installed"]');
  // The new version of the record is a pipe that nobody reads: the run stands there until it is killed.
  expect(Bun.spawnSync(["/usr/bin/mkfifo", held]).exitCode).toBe(0);
  const second = j.startAt(STARTED, "exit 128");
  const now = new Date(STARTED), posted = j.state + "/" + now.toLocaleDateString("sv-SE", { timeZone: "Asia/Jerusalem" });
  // The day's file is marked right after the post, so the run is killed only when both are there.
  try { await until("the second miss is posted", () => existsSync(posted) && readFileSync(posted, "utf8").includes("unreadable latest\n")); }
  finally { second.run.kill("SIGKILL"); await second.run.exited; rmSync(held); }
  const post = j.post(), later = { now, state: j.state, inbox: j.inbox };
  expect(post).toContain("Could not read " + TAGS + "exit code 128. The run before missed it too.\n");
  expect((await f.run({ latest: reply(503) }, later)).log).not.toContain("first miss");
  expect((await f.run({}, later)).code).toBe(0);
  expect(j.post()).toBe(post);
}, 60_000);

test.each(["after", "before"])("a first miss survives a kill right %s another source is posted in the same run", async when => {
  using f = fixture();
  await f.run();
  writeFileSync(f.record, '["latest"]');
  const day = f.state + "/" + f.now.toLocaleDateString("sv-SE", { timeZone: "Asia/Jerusalem" }), script = f.dir + "/run.ts";
  // The real check in its own process: "latest" misses for the second time and "installed" for the first. It kills itself when it
  // needs the inbox (before), or the first time it needs the state folder with the post marked (after): always at the same point.
  writeFileSync(script, `import { existsSync, readFileSync } from "node:fs";
import { check } from ${JSON.stringify(import.meta.dir + "/../src/modelcheck/main.ts")};
const { when, inbox, day, state, now, older, ...given } = ${JSON.stringify({ when, day, state: f.state, now: f.now, older, target: f.target, inbox: f.inbox, stored: f.dir + "/none" })};
await check({ ...given, now: new Date(now), log: () => {}, latest: () => { throw Error(); }, installed: () => older,
  get: async url => url.endsWith("/v1/models") ? Response.json({ data: [{ id: "claude-opus-5-6" }] })
    : url.endsWith("/credentials") ? Response.json({ files: [] }) : new Response("", { status: 503 }),
  get inbox() {
    if (when === "before") process.kill(process.pid, "SIGKILL");
    return inbox;
  },
  get state() {
    if (existsSync(day) && readFileSync(day, "utf8").includes("unreadable latest")) process.kill(process.pid, "SIGKILL");
    return state;
  } });
`);
  const killed = Bun.spawn([process.execPath, script], { env: { HOME: f.dir }, stdout: "ignore", stderr: "ignore" });
  await killed.exited;
  expect(killed.signalCode).toBe("SIGKILL");
  // Nothing was posted yet when it was killed before: then both are due in the next run.
  const second = await f.run({ installed: reply(503), ...(when === "before" ? { latest: reply(503) } : {}) });
  const again = (name: string) => "Could not read " + name + " (manifest on GitHub): HTTP status 503. The run before missed it too.\n";
  expect(second.post).toContain(again(INSTALLED + " " + older));
  if (when === "before") expect(second.post).toContain(again(NEWEST + " " + tag));
  // A source that is fine again is off the record with the next run that ends.
  else expect(readFileSync(f.record, "utf8")).toBe('["installed"]');
}, 60_000);

test("a run that was killed leaves no lock behind", async () => {
  using j = jobs();
  const entered = j.dir + "/entered", gate = j.dir + "/gate";
  expect(Bun.spawnSync(["/usr/bin/mkfifo", entered, gate]).exitCode).toBe(0);
  const first = j.start("echo in > '" + entered + "'; read go < '" + gate + "'; exit 128");
  let released;
  try {
    expect(await j.read(entered, first)).toBe("in\n");
    first.run.kill("SIGKILL");
    await first.run.exited;
    expect(first.run.signalCode).toBe("SIGKILL");
    // Its git must not keep the lock while the next run starts.
    expect((await j.start("exit 128").done).log).toContain(TAGS + "exit code 128");
  } finally {
    released = await j.open(gate, first);
  }
  expect(released).toBe(0);
}, 60_000);

test("a lock that cannot be used is not a run at work: the check goes on and alarms", async () => {
  using j = jobs();
  mkdirSync(j.state + "/run.lock");
  const { code, log } = await j.start("exit 128").done;
  expect(code).toBe(2);
  expect(log).toContain("run lock not usable: going on without it\n");
  expect(j.post()).toContain("Could not read " + TAGS + "exit code 128.");
});

const TAGS = "the newest T3 nightly on GitHub (tag list): ";
test.each<[string, string | undefined, string, string[]]>([
  ["exits with a code", "echo 'fatal: " + raw + "'; echo 'fatal: " + raw + "' >&2; exit 128", "exit code 128", []],
  ["hangs", "exec /bin/sleep 30", "timed out after 1 s", ["--git-timeout", "1"]],
  ["is killed", "kill -9 $$", "stopped by a signal", []],
  ["is not there", undefined, "git could not be started", []],
  ["lists no nightly", "echo 'abc\trefs/tags/v0.1.18'", "an answer without any nightly", []],
])("the real job says why the tag list failed: git %s", async (_name, git, why, args) => {
  const { code, log, post } = await job(git, ...args);
  expect(code).toBe(2);
  expect(post).toContain("Could not read " + TAGS + why + "." + NO_RECORD + "\n");
  expect(log).toContain("latest unreadable: " + TAGS + why + ".");
  expect(log + post).not.toMatch(/fatal|Command failed|ls-remote|Bearer|hub\.example|@example|fixture-private/);
});

test("the real job reads the tags and then names the manifest step", async () => {
  const { log } = await job("echo 'abc\trefs/tags/" + tag + "'");
  expect(log).toContain("latest " + tag + " unreadable: " + NEWEST + " " + tag + " (manifest on GitHub): the connection failed.");
});

test.each(["0", "-1", "1.5", "soon", ""])("the job refuses a git limit that is not a whole number of seconds: %p", async limit => {
  const { code, log, post } = await job("exit 1", "--git-timeout=" + limit);
  expect([code, post]).toEqual([2, ""]);
  expect(log).toStartWith("Usage: modelcheck ");
});

test("the log's redactor leaves the reasons readable", () => {
  for (const line of [TAGS + "timed out after 30 s", NEWEST + " " + tag + " (manifest on GitHub): HTTP status 503"]) expect(sanitizeOutput(line)).toBe(line);
});
