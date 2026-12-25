// What the model check says when it cannot read something, why, and when one miss is enough for an alarm.
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { hubTarget } from "../src/hubupdate/target";
import { sanitizeOutput } from "../src/lib/egress";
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
  const run = async (answers: Answers = {}, more: { now?: Date; installed?: () => string | undefined } = {}) => {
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
  return { now, state, record, target, run, [Symbol.dispose]: () => rmSync(dir, { recursive: true }) };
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

test("the errors of a real fetch give the same reasons", async () => {
  const forever = () => new Promise<Response>(() => {});
  using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: request => {
    const path = new URL(request.url).pathname;
    return path === "/hangs" ? forever() : path === "/moved" ? Response.redirect("/elsewhere", 302)
      : path === "/stalls" ? new Response(new ReadableStream({ start: c => c.enqueue(new TextEncoder().encode("{")) })) : garbled();
  } });
  const ask = (url: string) => () => fetch(url, { redirect: "error", signal: AbortSignal.timeout(200) });
  for (const [url, why] of [
    [server.url + "hangs", "timed out after 20 s"], [server.url + "stalls", "timed out after 20 s"],
    [server.url + "moved", "redirected to another address"], [server.url + "page", "an answer the check could not understand"],
    ["http://127.0.0.1:1/", "the connection failed"],
  ] as const) {
    using f = fixture();
    expect((await f.run({ models: ask(url) })).post).toContain(HUB + " (hub): " + why + ".\n");
  }
});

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

test("a miss before midnight counts for the run after it, and every day has its own alarm", async () => {
  using f = fixture();
  const clock = (d: Date) => d.toLocaleTimeString("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" });
  const midnight = new Date();
  midnight.setUTCSeconds(0, 0);
  do midnight.setUTCMinutes(midnight.getUTCMinutes() + 1); while (clock(midnight) !== "00:00");
  const at = (minutes: number) => ({ now: new Date(midnight.getTime() + minutes * 60_000) });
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
function jobs() {
  const dir = mkdtempSync(tmpdir() + "/modelcheck-job-"), inbox = dir + "/inbox", state = dir + "/state", dead = "http://127.0.0.1:1";
  mkdirSync(state);
  let count = 0;
  const start = (git: string | undefined, ...args: string[]) => {
    const path = dir + "/bin" + count++;
    mkdirSync(path);
    if (git !== undefined) { writeFileSync(path + "/git", "#!/bin/sh\n" + git); chmodSync(path + "/git", 0o755); }
    const run = Bun.spawn([process.execPath, "src/modelcheck/main.ts", "--inbox", inbox, "--state", state, ...args], {
      env: { HOME: dir, PATH: path, HTTPS_PROXY: dead, https_proxy: dead, CLICKHOUSE_URL: dead }, stdout: "pipe", stderr: "ignore",
    });
    return { run, done: new Response(run.stdout).text().then(async log => ({ code: await run.exited, log })) };
  };
  return { dir, state, start, record: state + "/last-run-missed.json", post: () => existsSync(inbox) ? readFileSync(inbox, "utf8") : "",
    [Symbol.dispose]: () => rmSync(dir, { recursive: true }) };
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
    expect(await new Response(Bun.spawn(["/bin/cat", entered]).stdout).text()).toBe("in\n");
    const second = await j.start("exit 128").done;
    expect(second).toEqual({ code: 2, log: "another run of the model check is at work: this one checked and posted nothing\n" });
    expect([readFileSync(j.record, "utf8"), j.post()]).toEqual(["[]", ""]);
  } finally {
    await Bun.spawn(["/bin/sh", "-c", "echo go > '" + gate + "'"]).exited;
  }
  expect((await first.done).log).toContain("latest: first miss, no alarm unless the next run misses it too");
  // The lock is free again, although its file stays.
  await j.start("exit 128").done;
  expect(j.post()).toContain("Could not read " + TAGS + "exit code 128. The run before missed it too.\n");
});

test("a run that was killed leaves no lock behind", async () => {
  using j = jobs();
  const entered = j.dir + "/entered";
  expect(Bun.spawnSync(["/usr/bin/mkfifo", entered]).exitCode).toBe(0);
  const first = j.start("echo in > '" + entered + "'; exec /bin/sleep 3");
  await new Response(Bun.spawn(["/bin/cat", entered]).stdout).text();
  first.run.kill("SIGKILL");
  await first.run.exited;
  // Its git is still running here and must not hold the lock either.
  expect((await j.start("exit 128").done).log).toContain(TAGS + "exit code 128");
});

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
