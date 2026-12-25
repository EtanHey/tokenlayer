import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIVE_QUERY_SQL } from "../../ratchet/live-sql";
import { liveRows, type Row } from "../../ratchet/live-schedule";
import { childEnv } from "../support/child-process";

const ID = "ch_live_query_p95_ms", RUNS = 20;
const rows = liveRows(JSON.parse(readFileSync("ratchet/rows.json", "utf8")).rows as Row[]);
const listed = rows.find((r) => r.id === ID)!;

// The row's own command against a stand-in ClickHouse with fixed readings; HOME is empty, so no real login is read.
type Reading = (n: number) => string | Response | Promise<string | Response>;
let merges: Reading, processes: Reading, slowRuns: number, runMs: number;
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
      if (what === "run") { if (n < slowRuns) await Bun.sleep(runMs); return new Response("s0\t10\n"); }
      const answer = await (what === "merges" ? merges : processes)(n);
      return typeof answer === "string" ? new Response(answer) : answer;
    } finally { open[kind]--; }
  } });
});
afterAll(() => { server.stop(true); rmSync(home, { recursive: true, force: true }); });
beforeEach(() => { merges = () => "0\t0\n"; processes = () => "0\t0\t\n"; slowRuns = 0; runMs = 300; seen = []; overlaps = 0; });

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
  const [, load, rest] = /^load (\d+\.\d); (.+)$/.exec(m.say) ?? [];
  expect(Number(load)).toBeGreaterThanOrEqual(0);
  return { ...m, rest };
}
const denied = () => new Response("Code: 497. DB::Exception: private: Not enough privileges", { status: 403, headers: { "x-clickhouse-exception-code": "497" } });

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
  seen = []; slowRuns = RUNS; runMs = 85;
  // The worst there is: each table is cut off, one after the other.
  merges = late; processes = (n) => n === 1 ? late(n) : "0\t0\t\n";
  const r = await spawn(["ratchet/live-schedule.ts"], { TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: join(home, "slow-state.json") }, repo);
  expect({ exit: r.exit, err: r.err }).toEqual({ exit: 0, err: "" });
  expect(JSON.parse(r.last).say[ID]).toMatch(/^value \d+(\.\d+)?, threshold ≤ 250 ms; load \d+\.\d; merges not read \(timed out\); no other queries \(read 1 of 21 times\)$/);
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

test("the 15-minute job: a red post carries the number, the limit and the line; so does the cleared one", async () => {
  const outbox = join(home, "outbox.md"), state = join(home, "state.json");
  const others = Object.fromEntries(rows.filter((r) => r.id !== ID).map((r) => [r.id, "skip"]));
  writeFileSync(outbox, "");
  const job = async () => {
    seen = [];
    const r = await spawn(["ratchet/live-schedule.ts"], { TOKENLAYER_RATCHET_OUTBOX: outbox, TOKENLAYER_RATCHET_STATE: state, TOKENLAYER_RATCHET_OVERRIDE: JSON.stringify(others) });
    expect({ exit: r.exit, err: r.err }).toEqual({ exit: 0, err: "" });
    return { log: JSON.parse(r.last), posts: readFileSync(outbox, "utf8").split("\n").filter((l) => l.startsWith("### ")) };
  };
  slowRuns = 2; // The 19th of 20 is the p95.
  processes = () => "1\t9.5\tInsert\n";
  // The first slow run is only in the job's log, with its number and moment; the second one posts.
  const first = await job();
  expect(first.posts).toEqual([]);
  expect(first.log.fail).toEqual([]);
  expect(first.log.say[ID]).toMatch(/^value \d+(\.\d+)?, threshold ≤ 250 ms; load .+ \(Insert\); not posted: posts if the next run fails too$/);
  const red = await job();
  const line =(word: string, rest: string) => new RegExp(`${word} ${ID}: value \\d+(\\.\\d+)?, threshold ≤ ${listed.ceiling} ms; load \\d+\\.\\d; no merges; ${rest}$`);
  expect(red.posts).toHaveLength(1);
  expect(red.posts[0]).toMatch(line("FAIL", "at most 1 other query at once, the longest 9\\.5 s \\(Insert\\); the run before: \\d+(\\.\\d+)?"));
  expect(red.log.fail).toEqual([ID]);

  slowRuns = 0; processes = () => "0\t0\t\n";
  const green = await job();
  expect(green.posts).toHaveLength(2);
  expect(green.posts[1]).toMatch(line("cleared", "no other queries"));
  // A green run posts nothing more, but its number and moment stay in the job's log, to compare a red one with.
  expect(green.log.say[ID]).toMatch(/^value \d+(\.\d+)?, threshold ≤ 250 ms; load /);
}, 15_000);
