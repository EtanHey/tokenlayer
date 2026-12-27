import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIVE_QUERY_SQL } from "../../ratchet/live-sql";
import { liveRows, plan, type Row } from "../../ratchet/live-schedule";
import { readHeartbeatAge } from "../../ratchet/heartbeat-age";
import * as usage from "../../ratchet/usage-age";
import { childEnv } from "../support/child-process";
import { refusedUrl } from "../support/refused-port";

const ID = "ch_live_query_p95_ms", RUNS = 20;
const rows = liveRows(JSON.parse(readFileSync("ratchet/rows.json", "utf8")).rows as Row[]);
const listed = rows.find((r) => r.id === ID)!;

// The row's own command against a stand-in ClickHouse with fixed readings; HOME is empty, so no real login is read.
type Reading = (n: number) => string | Response | Promise<string | Response>;
let merges: Reading, processes: Reading;
// The two clocks of run n: how long its answer takes to come, and how long the store says the query took (a string is
// sent as the header itself, null sends no header).
let tripMs: (n: number) => number, storeMs: (n: number) => number | string | null, body: (n: number) => string;
const summary = (ms: number) => JSON.stringify({ read_rows: "10", result_rows: "1", elapsed_ns: String(Math.round(ms * 1e6)), memory_usage: "4096" });
let seen: { what: "run" | "merges" | "processes"; sql: string; queryId: string }[], overlaps: number;
let server: ReturnType<typeof Bun.serve>, home: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "live-query-moment-"));
  const open = { run: 0, reading: 0 };
  server = Bun.serve({ port: 0, async fetch(req) {
    const sql = await req.text();
    const what = sql === LIVE_QUERY_SQL ? "run" : sql.includes("system.merges") ? "merges" : "processes";
    const n = seen.filter((s) => s.what === what).length, kind = what === "run" ? "run" : "reading";
    seen.push({ what, sql, queryId: new URL(req.url).searchParams.get("query_id") ?? "" });
    open[kind]++;
    if (open.run && (open.reading || open.run > 1)) overlaps++;
    try {
      if (what === "run") {
        if (tripMs(n)) await Bun.sleep(tripMs(n));
        const said = storeMs(n);
        return new Response(body(n), said === null ? {} : { headers: { "X-ClickHouse-Summary": typeof said === "number" ? summary(said) : said } });
      }
      const answer = await (what === "merges" ? merges : processes)(n);
      return typeof answer === "string" ? new Response(answer) : answer;
    } finally { open[kind]--; }
  } });
});
afterAll(() => { server.stop(true); rmSync(home, { recursive: true, force: true }); });
beforeEach(() => { merges = () => "0\t0\n"; processes = () => "0\t0\t\n"; tripMs = () => 0; storeMs = () => 45; body = () => "s0\t10\n"; seen = []; overlaps = 0; });

const env = (extra = {}) => childEnv({ HOME: home, CLICKHOUSE_URL: server.url.origin, CLICKHOUSE_USER: "fixture", CLICKHOUSE_PASSWORD: "private", ...extra });
async function spawn(args: string[], extra = {}, cwd = process.cwd()) {
  const p = Bun.spawn([process.execPath, ...args], { cwd, env: env(extra), stdout: "pipe", stderr: "pipe" });
  const [exit, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  expect(out + err).not.toContain("private");
  return { exit, err, last: out.trim().split("\n").pop()! };
}
async function probe() {
  seen = [];
  const { exit, err, last } = await spawn(["ratchet/live.ts", ID]);
  expect({ exit, err }).toEqual({ exit: 0, err: "" });
  const m = JSON.parse(last) as { value: number; say: string };
  expect(m.value).toBeGreaterThan(0);
  // The Mac's own load is the one reading a stand-in cannot fix.
  const [, trip, load, rest] = /^20 trips took up to (\d+) ms here; load (\d+\.\d); (.+)$/.exec(m.say) ?? [];
  expect(Number(load)).toBeGreaterThanOrEqual(0);
  return { ...m, trip: Number(trip), rest };
}
const denied = () => new Response("Code: 497. DB::Exception: private: Not enough privileges", { status: 403, headers: { "x-clickhouse-exception-code": "497" } });

test("the value is the second slowest by the store's own clock, whatever the trips took here", async () => {
  storeMs = (n) => 60 + n; // 60 to 79: the second slowest is 78.
  tripMs = (n) => n < 5 ? 300 : 0;
  const late = await probe();
  expect(late.value).toBe(78);
  expect(late.trip).toBeGreaterThanOrEqual(300);
  // The other way round: a quick way to the store does not hide a slow store.
  tripMs = () => 0; storeMs = (n) => n < 2 ? 900.5 : 45;
  const slow = await probe();
  expect(slow.value).toBe(900.5);
  expect(slow.trip).toBeLessThan(900);
}, 15_000);

test("an answer that does not say how long the store took is MISSING, never timed here instead", async () => {
  for (const said of [null, "", "not json", "null", "{}", '{"elapsed_ns":""}', '{"elapsed_ns":"0"}', '{"elapsed_ns":"-5"}', '{"elapsed_ns":"1.5e7"}', '{"elapsed_ns":null}', '{"elapsed_ns":["45000000"]}']) {
    // One such answer in 20 is enough: the second slowest of 19 is another number.
    seen = []; storeMs = (n) => n === 11 ? said : 45;
    const r = await spawn(["ratchet/live.ts", ID]);
    expect({ said, failed: r.exit !== 0, last: r.last }).toEqual({ said, failed: true, last: "" });
    expect(r.err).toContain("does not say how long the store took");
  }
}, 30_000);

test("an answer that is not the query's result is MISSING in both rows, however quick and well its header reads", async () => {
  // All with status 200 and a good summary: an error after a row, none at all, cut short, or not a session and its count.
  for (const bad of ["s0\t10\nCode: 395. DB::Exception: private\n", "s0\t10\n__exception__\nprivate\n", "", "s0\t10", "s0\n", "s0\t0\n", "s0\t10\t1\n"]) {
    for (const id of [ID, "ch_live_query_trip_p95_ms"]) {
      seen = []; body = (n) => n === 11 ? bad : "s0\t10\ns1\t2\n";
      const r = await spawn(["ratchet/live.ts", id]);
      expect({ bad, id, failed: r.exit !== 0, last: r.last }).toEqual({ bad, id, failed: true, last: "" });
      expect(r.err).toContain("the answer is not the live query's result");
    }
  }
  // Good: a name with an escaped tab, and an empty one.
  body = () => "s\\t0\t10\n\t2\n";
  expect((await probe()).value).toBe(45);
}, 30_000);

test("a busy moment: the most seen at any reading, even one that only one reading saw", async () => {
  merges = (n) => n === 7 ? "2\t3400000000\n" : "1\t52000000\n";
  processes = (n) => n === 12 ? "3\t12.41\tInsert\n" : "1\t0.004\tSelect\n";
  expect((await probe()).rest).toBe("at most 2 merges at once (3.4 GB); at most 3 other queries at once, the longest 12.4 s (Insert)");
});

test("a quiet moment", async () => {
  expect((await probe()).rest).toBe("no merges; no other queries");
});

test("a reading before the first run, between runs and after the last; never during one, and the 20 runs stay as they were", async () => {
  await probe();
  const readings = Array.from({ length: RUNS + 1 }, () => ["reading", "reading"]);
  expect(seen.map((s): string => s.what === "run" ? "run" : "reading")).toEqual(readings.flatMap((pair, i) => i ? ["run", ...pair] : pair));
  expect(overlaps).toBe(0);
  // Everything this probe sends carries one name, and the reading leaves exactly that name out: it never counts itself.
  const own = /NOT startsWith\(query_id, '([\w-]{20,})'\)/.exec(seen.find((s) => s.what === "processes")!.sql)![1]!;
  expect(seen.filter((s) => !s.queryId.startsWith(own))).toEqual([]);
  expect(new Set(seen.map((s) => s.queryId)).size).toBe(seen.length);
});

test("no right to read: the number stands and the line says what is missing", async () => {
  merges = denied; processes = denied;
  expect((await probe()).rest).toBe("merges not read (no right); other queries not read (no right)");
  merges = () => "1\t52000000\n";
  expect((await probe()).rest).toBe("at most 1 merge at once (52 MB); other queries not read (no right)");
  merges = (n) => n === 3 ? denied() : "0\t0\n"; processes = () => "0\t0\t\n";
  expect((await probe()).rest).toBe("no merges (read 20 of 21 times); no other queries");
});

// The stand-in goes on working after the probe hangs up, as ClickHouse does.
const late: Reading = async () => { await Bun.sleep(1_500); return "0\t0\t\n"; };

test("a cut-off reading is over on the server before the next timed run, and its table is not read again", async () => {
  merges = (n) => n === 2 ? late(n) : "0\t0\n";
  expect((await probe()).rest).toBe("no merges (read 2 of 21 times); no other queries");
  expect(seen.filter((s) => s.what === "merges")).toHaveLength(3);
  expect(seen.filter((s) => s.what === "run")).toHaveLength(RUNS);
  expect(overlaps).toBe(0);
  merges = late;
  expect((await probe()).rest).toBe("merges not read (timed out); no other queries");
}, 15_000);

test("readings that are slow but answer stop after a second in all for their table", async () => {
  merges = async () => { await Bun.sleep(300); return "0\t0\n"; };
  expect((await probe()).rest).toBe("no merges (read 3 of 21 times); no other queries");
  expect(seen.filter((s) => s.what === "merges").length).toBeLessThanOrEqual(4);
  expect(overlaps).toBe(0);
}, 15_000);

test("the row's time limit leaves the 20 runs their 30 s: slow runs plus the slowest readings still give the number", async () => {
  // The real job on a copy of the repo with 28 s taken off the limit: the runs get 2 s instead of 30, the readings all of theirs.
  const repo = join(home, "repo"), outbox = join(home, "slow-outbox.md");
  for (const dir of ["ratchet", "src"]) cpSync(dir, join(repo, dir), { recursive: true });
  writeFileSync(join(repo, "ratchet/rows.json"), JSON.stringify({ schema: 1, rows: [{ ...listed, timeout_s: listed.timeout_s - 28 }] }));
  seen = []; tripMs = () => 85;
  // The worst there is: each table is cut off, one after the other.
  merges = late; processes = (n) => n === 1 ? late(n) : "0\t0\t\n";
  const r = await spawn(["ratchet/live-schedule.ts"], { TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: join(home, "slow-state.json") }, repo);
  expect({ exit: r.exit, err: r.err }).toEqual({ exit: 0, err: "" });
  expect(JSON.parse(r.last).say[ID]).toMatch(/^value \d+(\.\d+)?, threshold ≤ 250 ms; 20 trips took up to \d+ ms here; load \d+\.\d; merges not read \(timed out\); no other queries \(read 1 of 21 times\)$/);
  expect(seen.filter((s) => s.what === "run")).toHaveLength(RUNS);
}, 20_000);

test("a garbled reading is missing, not quiet, and only a plain word is printed as a kind", async () => {
  merges = () => "\n"; processes = () => "1\t2\tSELECT private FROM x\n";
  expect((await probe()).rest).toBe("merges not read (failed); at most 1 other query at once, the longest 2.0 s");
});

test("a failing timed query still fails the probe", async () => {
  const broken = Bun.serve({ port: 0, fetch: async (req) => (await req.text()) === LIVE_QUERY_SQL ? new Response("", { status: 500 }) : new Response("0\t0\t\n") });
  try {
    const r = await spawn(["ratchet/live.ts", ID], { CLICKHOUSE_URL: broken.url.origin });
    expect(r.exit).not.toBe(0); expect(r.last).toBe("");
  } finally { broken.stop(true); }
});

// The 15-minute job with every other row held, on its own outbox and state file; `saved` is the state file it finds.
function jobs(name: string, saved?: object, ids = [ID], extra = {}) {
  const outbox = join(home, `${name}-outbox.md`), state = join(home, `${name}-state.json`);
  const others = Object.fromEntries(rows.filter((r) => !ids.includes(r.id)).map((r) => [r.id, "skip"]));
  writeFileSync(outbox, "");
  if (saved) writeFileSync(state, JSON.stringify(saved));
  return async (err = "") => {
    seen = [];
    const r = await spawn(["ratchet/live-schedule.ts"], { ...extra, TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: state, TOKENLAYER_RATCHET_OVERRIDE: JSON.stringify(others) });
    expect({ exit: r.exit, err: r.err }).toEqual({ exit: 0, err });
    return { err: r.err, log: JSON.parse(r.last), posts: readFileSync(outbox, "utf8").split("\n").filter((l) => l.startsWith("### ")) };
  };
}

const p95 = "hub_mgmt_latency_p95_ms", p50 = "hub_mgmt_latency_p50_ms", beat = "ship_heartbeat_age_s_m4";
async function hubJob(name: string, answer: (n: number) => Response | Promise<Response>, id = p95) {
  let requests = 0;
  const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => answer(++requests) });
  try {
    const run = jobs(name, undefined, [id], { TOKENLAYER_HUB_URL: hub.url.origin, CLIPROXY_MGMT_KEY: "private" });
    const result = await run();
    return { ...result, requests };
  } finally { hub.stop(true); }
}
const slowHub = async () => { await Bun.sleep(1250); return Response.json({ files: [] }); };
test("hub timeouts count as slow samples, with the same load reading as the store", async () => {
  for (const id of [p95, p50]) {
    const { requests, posts, log } = await hubJob(id, n => n === 2 || n === 3 ? slowHub() : Response.json({ files: [] }), id);
    expect(requests).toBe(20);
    expect(log.say[id]).toMatch(/2 of 20 timed out; load \d+\.\d/);
    if (id === p95) expect(posts[0]).toContain(`FAIL ${id}: value 1000, threshold ≤ 250 ms; 2 of 20 timed out; load `);
    else expect(posts).toEqual([]);
  }
}, 15_000);

for (const status of [401, 403, 302, 201, 200]) test(`hub stops at the first bad answer (${status})`, async () => {
  const { requests, posts } = await hubJob(String(status), () => new Response("private", { status, headers: { Location: "/again" } }));
  expect(requests).toBe(1);
  expect(posts[0]).toContain(`value MISSING, threshold ≤ 250 ms; the hub answered ${status}`);
  if (status === 200) expect(posts[0]).toContain("no files list");
});

test("hub and heartbeat failures keep their reasons when the job posts one shared line", async () => {
  processes = () => new Response("private", { status: 403 });
  const { posts } = await jobs("shared", undefined, [p95, p50, "ship_heartbeat_age_s_m1"],
    { TOKENLAYER_HUB_URL: server.url.origin, CLIPROXY_MGMT_KEY: "private" })();
  expect(posts).toHaveLength(1);
  expect(posts[0]).toContain("the hub answered 403");
  expect(posts[0]).toContain("heartbeat store failed");
});

test("hub connection refused says why", async () => {
  const refused = await jobs("refused", undefined, [p95], { TOKENLAYER_HUB_URL: refusedUrl, CLIPROXY_MGMT_KEY: "private" })();
  expect(refused.posts[0]).toContain("value MISSING, threshold ≤ 250 ms; hub connection failed");
});
for (const status of [401, 403]) test(`repair: slow ${status} stops after one request`, async () => {
  const { requests, posts } = await hubJob("late" + status, async () => { await Bun.sleep(1250); return new Response("", { status }); });
  expect(requests).toBe(1);
  expect(posts[0]).toContain(`the hub answered ${status}`);
}, 18_000);
const good = () => Response.json({ files: [] });
test("repair: no first answer stops after one request", async () => {
  const { requests, posts } = await hubJob("silent", async () => { await Bun.sleep(6000); return good(); });
  expect(requests).toBe(1);
  expect(posts[0]).toContain("value MISSING, threshold ≤ 250 ms; no answer in 5 s");
}, 18_000);
test("repair: a slow first success counts, a later refusal stops", async () => {
  const first = await hubJob("late-good", n => n === 1 ? slowHub() : good());
  expect(first.requests).toBe(20);
  expect(first.log.say[p95]).toContain("0 of 20 timed out");
  const mid = await hubJob("mid", n => n === 7 ? new Response("", { status: 403 }) : good());
  expect(mid.requests).toBe(7);
  expect(mid.posts[0]).toContain("the hub answered 403");
});
test("repair: eleven stalled bodies after a good answer settle even p50", async () => {
  const { requests, posts } = await hubJob("body", n => n === 1 ? good() : new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode("{")); },
  })), p50);
  expect(requests).toBe(12);
  expect(posts[0]).toContain("value 1000, threshold ≤ 100 ms; stopped after 11 of 20 timed out");
}, 19_000);
test("repair: a broken body is distinct from invalid JSON", async () => {
  const hub = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: {
    data(socket) {
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{");
      setTimeout(() => socket.end(), 50);
    },
  } });
  try {
    const { posts } = await jobs("broken", undefined, [p95], { TOKENLAYER_HUB_URL: `http://127.0.0.1:${hub.port}`, CLIPROXY_MGMT_KEY: "private" })();
    expect(posts[0]).toContain("hub connection broke during the 200 response");
  } finally { hub.stop(true); }
});

function heartbeatJob(name: string, script: string) {
  writeFileSync(join(home, "ssh"), "#!/bin/sh\n" + script, { mode: 0o755 });
  return jobs(name, { version: 3, rows: { [beat]: "fail" } }, [beat], { PATH: home, TOKENLAYER_M4_HOST: "fixture.invalid" });
}
test("repair: the age alarm survives repeated local ssh timeouts, but sleep stays quiet", async () => {
  const row = rows.find(r => r.id === beat)!;
  const ssh = spyOn(usage, "sshM4");
  try {
    async function runs(ms: number, reply: usage.Probe) {
      ssh.mockImplementation((_, __, limit = 0) => ms > limit ? { timedOut: true, exitCode: null, stdout: "", stderr: "" } : reply);
      const age = await readHeartbeatAge("m4", async () => [{ n: 1, age_s: 5000 }]);
      const result = { row, ...(age && typeof age === "object" ? age : { value: age }) };
      let last = plan([], {}, new Date(0));
      return Array.from({ length: 6 }, (_, i) => {
        last = plan([result], last.state, new Date(i * 900_000), {}, last);
        return last.lines.join("");
      });
    }
    const awake = { exitCode: 0, stdout: "wake\nboot\nnow 9000", stderr: "" };
    expect(await runs(14_000, awake)).toEqual(["", "", "", "", expect.stringContaining("M4 ssh timed out, for 60 min"), ""]);
    expect((await runs(12_000, awake))[0]).toContain("value 5000");
    expect(await runs(10_500, { exitCode: 255, stderr: "Operation timed out", stdout: "" })).toEqual(Array(6).fill(""));
  } finally { ssh.mockRestore(); }
});
test("repair: ssh refusal names the probe", async () => {
  expect((await heartbeatJob("denied", "exit 255")()).posts[0]).toContain("M4 ssh probe failed");
});

test("heartbeat names a store timeout and still fails on an awake Mac's first stale beat", async () => {
  const awake = "echo wake; echo boot; echo now 5000";
  processes = async () => { await Bun.sleep(14_000); return '{"n":1,"age_s":10}\n'; };
  const job = heartbeatJob("store", awake);
  expect((await job()).posts[0]).toContain("value MISSING, threshold ≤ 900 s; heartbeat store timed out");
  processes = () => '{"n":1,"age_s":901}\n';
  expect((await job()).posts[1]).toContain(`FAIL ${beat}: value 901, threshold ≤ 900 s`);
}, 20_000);

test("the 15-minute job: slow trips to a quick store never post, and stay in its log", async () => {
  const job = jobs("busy-mac");
  storeMs = () => 77; tripMs = (n) => n < 5 ? 277 : 0;
  const runs = [await job(), await job()];
  expect(runs[1]!.posts).toEqual([]);
  for (const { log } of runs) {
    expect(log.fail).toEqual([]);
    expect(log.say[ID]).toMatch(/^value 77, threshold ≤ 250 ms; 20 trips took up to (2[789]\d|[3-9]\d\d|\d{4}) ms here; load \d+\.\d; no merges; no other queries$/);
  }
}, 15_000);

test("the job's own time is a row of its own: the second slowest trip, by this program's clock only", async () => {
  tripMs = (n) => [300, 800][n] ?? 0; storeMs = () => null; // It does not need the store's number.
  const { exit, last } = await spawn(["ratchet/live.ts", "ch_live_query_trip_p95_ms"]);
  expect(exit).toBe(0);
  expect(Number(last)).toBeGreaterThanOrEqual(300);
  expect(Number(last)).toBeLessThan(800);
  expect(seen.map((s) => s.what)).toEqual(Array(RUNS).fill("run"));
});

test("the 15-minute job: a store that stops saying how long it took posts MISSING on the second run", async () => {
  const job = jobs("no-header"), err = `${ID}: measurement failed (exit 1)\n`;
  storeMs = () => null;
  expect((await job(err)).posts).toEqual([]);
  const { posts } = await job(err);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toEndWith(`FAIL ${ID}: value MISSING, threshold ≤ 250 ms; the run before: MISSING`);
}, 15_000);

test("the first run after the install: a slow run by the old clock is not the first of two", async () => {
  storeMs = () => 300;
  // The file of the job before this one (version 2), and of the ones before that (no version).
  for (const [name, version] of [["old-2", { version: 2 }], ["old-none", {}]] as const) {
    const job = jobs(name, { ...version, rows: { [ID]: "pass" }, waiting: { [ID]: 276.7 } });
    expect((await job()).posts).toEqual([]);
    const { posts } = await job(); // By the new clock it waits for its second run like any other, and names the right one.
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatch(/ FAIL .+; the run before: 300$/);
  }
  // A run that could not measure says the same by either clock, so it still counts.
  const { posts } = await jobs("old-missing", { version: 2, rows: { [ID]: "pass" }, waiting: { [ID]: null } })();
  expect(posts[0]).toEndWith("; the run before: MISSING");
}, 30_000);

test("the first run after the install: an alarm the old clock posted stays open or ends with one cleared line", async () => {
  const saved = { version: 2, rows: { [ID]: "fail" }, waiting: {} };
  storeMs = () => 300;
  expect(await jobs("old-open", saved)()).toMatchObject({ posts: [], log: { fail: [ID] } });
  storeMs = () => 77;
  const job = jobs("old-alarm", saved);
  await job();
  const { posts } = await job();
  expect(posts).toHaveLength(1);
  expect(posts[0]).toContain(` cleared ${ID}: value 77, threshold ≤ 250 ms; 20 trips took up to `);
}, 15_000);

test("the 15-minute job: a red post carries the number, the limit and the line; so does the cleared one", async () => {
  const job = jobs("red");
  storeMs = (n) => n < 2 ? 300 : 45; // The 19th of 20 is the p95.
  processes = () => "1\t9.5\tInsert\n";
  // The first slow run is only in the job's log, with its number and moment; the second one posts.
  const first = await job();
  expect(first.posts).toEqual([]);
  expect(first.log.fail).toEqual([]);
  expect(first.log.say[ID]).toMatch(/^value 300, threshold ≤ 250 ms; 20 trips took up to \d+ ms here; load .+ \(Insert\); not posted: posts if the next run fails too$/);
  const red = await job();
  const line =(word: string, rest: string) => new RegExp(`${word} ${ID}: value \\d+(\\.\\d+)?, threshold ≤ ${listed.ceiling} ms; 20 trips took up to \\d+ ms here; load \\d+\\.\\d; no merges; ${rest}$`);
  expect(red.posts).toHaveLength(1);
  expect(red.posts[0]).toMatch(line("FAIL", "at most 1 other query at once, the longest 9\\.5 s \\(Insert\\); the run before: \\d+(\\.\\d+)?"));
  expect(red.log.fail).toEqual([ID]);

  storeMs = () => 45; processes =() => "0\t0\t\n";
  const green = await job();
  expect(green.posts).toHaveLength(2);
  expect(green.posts[1]).toMatch(line("cleared", "no other queries"));
  // A green run posts nothing more, but its number and moment stay in the job's log, to compare a red one with.
  expect(green.log.say[ID]).toMatch(/^value 45, threshold ≤ 250 ms; 20 trips took up to \d+ ms here; load /);
}, 15_000);

test("the 15-minute job: an empty answer from the store is MISSING and never ends an open alarm; a real 0 does", async () => {
  // Two rows whose limit is a maximum, each read as one number: an empty text counted as 0 would be good in both.
  const said = (line: string) => line.split(" ").slice(7, 11).join(" ");
  const ids = ["shipper_live_lag_s", "jev_unreconciled_24h"];
  for (const [i, blank] of ["", "\n"].entries()) for (const zero of ["0", "0\n"]) {
    const job = jobs(`blank-${i}-${zero.length}`, undefined, ids);
    processes = () => "61\n";
    expect((await job()).posts.map(said)).toEqual(ids.map((id) => `FAIL ${id}: value 61,`));
    processes = () => blank;
    const { err, log, posts } = await job(expect.any(String)); // Compared below, beside what was posted.
    expect({ blank, fail: log.fail, posts: posts.slice(2).map(said), err })
      .toEqual({ blank, fail: ids, posts: ids.map((id) => `FAIL ${id}: value MISSING,`), err: ids.map((id) => `${id}: measurement failed (exit 1)\n`).join("") });
    processes = () => zero;
    const good = await job();
    expect({ zero, fail: good.log.fail, posts: good.posts.slice(4).map(said) })
      .toEqual({ zero, fail: [], posts: ids.map((id) => `cleared ${id}: value 0,`) });
  }
}, 30_000);
