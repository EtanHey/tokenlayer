import { afterAll, expect, test as unit } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { concurrentTest as test } from "../support/clickhouse-gate";
import { FIXTURE_HOME, recentDay } from "../support/recent-day";
import { applySchema } from "../../src/lib/schema";
import { ClickHouse } from "../../src/lib/clickhouse";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { rollupDaily, type RollupOptions } from "../../src/usage-daily/rollup";
import { batches, loadState, refreshShares, saveState, sharesSQL, type State } from "../../src/usage-daily/shares";
import { readExistingDaily, writeDailyDiff } from "../../src/usage-daily/store";
import { addDays, type UsageDailyRow } from "../../src/usage-daily/types";

/**
 * The guard of shares.ts. Two rollups read the same session_events: one keeps shares between runs and publishes to
 * usage_daily, the other is the full computation (no state file) and publishes to a copy of that table. After every event
 * both tables must hold the same rows.
 */
const REFERENCE = "usage_daily_reference";

/** A client that can publish to the reference table, move the server's clock, and act before or fail a statement. */
class Client extends ClickHouse {
  before: ((what: string) => Promise<void> | void) | null = null;
  constructor(base: ClickHouse, readonly prefix: string, readonly clock: { days: number; at?: number } = { days: 0 }, readonly reference = false) { super(base.config); }
  // Scope table names in queries (including system.parts and system.tables predicates)
  // and the INSERT statement in the URL. Leave the JSON body and insert settings intact.
  protected override post(...args: Parameters<ClickHouse["post"]>) {
    const [, params, body] = args;
    const scope = (sql: string) => sql.replace(/\b(session_events|usage_hourly|usage_daily(?:_reference)?(?:_runs)?|exchanged)\b/g, this.prefix + "$1");
    const query = params.get("query");
    if (query) params.set("query", scope(query));
    else if (typeof body === "string") args[2] = scope(body);
    return super.post(...args);
  }
  private name(sql: string) {
    const { at } = this.clock;
    if (at !== undefined) sql = sql.replaceAll("now64(3)", `fromUnixTimestamp64Milli(${at})`).replaceAll("now()", `toDateTime(${Math.floor(at / 1000)})`);
    const clocked = this.clock.days ? sql.replace(/\bnow(64)?\((3?)\)/g, (call) => `(${call} + INTERVAL ${this.clock.days} DAY)`) : sql;
    return this.reference ? clocked.replaceAll(/\busage_daily\b/g, REFERENCE).replaceAll(/\busage_daily_runs\b/g, `${REFERENCE}_runs`) : clocked;
  }
  override async exec(sql: string, opts: Parameters<ClickHouse["exec"]>[1] = {}) {
    await this.before?.(sql);
    return super.exec(this.name(sql), opts);
  }
  override async insert(table: string, rows: readonly unknown[], token?: string) {
    await this.before?.(`INSERT ${table}`);
    return super.insert(this.reference ? this.name(table) : table, rows, token);
  }
}

type Line = Record<string, unknown> & { machine: string; path: string; ts: string };

let server: Promise<LocalClickHouse> | undefined;
let nextCase = 0;
afterAll(async () => { if (server) await (await server).stop(); });

async function setUp(command = false) {
  const local = await (server ??= startLocalClickHouse({ prepare: applySchema }));
  // Only the CLI child needs the original names. Each other case owns empty copies
  // with the same engines, partition keys and TTLs until the server is stopped.
  const prefix = command ? "" : `case${++nextCase}_`;
  const ch = new Client(local.client, prefix);
  if (prefix) for (const table of ["session_events", "usage_daily", "usage_hourly", "usage_daily_runs"]) {
    await local.client.exec(`CREATE TABLE tokenlayer.${prefix}${table} AS tokenlayer.${table}`);
  }
  await ch.exec(`CREATE TABLE tokenlayer.${REFERENCE} AS tokenlayer.usage_daily`);
  await ch.exec(`CREATE TABLE tokenlayer.${REFERENCE}_runs AS tokenlayer.usage_daily_runs`);
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".local/usage-daily-shares-"));
  const file = join(dir, "state", "usage-daily.json");
  /** Days added to the server's clock, for both rollups. */
  const clock: Client["clock"] = { days: 0 };
  const kept = new Client(local.client, prefix, clock);
  const reference = new Client(local.client, prefix, clock, true);
  const warnings: string[] = [];
  // Without the zeroed rows, as every reader of the table does: only the rollup that saw a line come and go has zeroed its row.
  const daily = (table: string) => ch.queryJSON(
    `SELECT * EXCEPT updated_at FROM tokenlayer.${table} FINAL WHERE messages > 0 OR sessions > 0 ORDER BY day, machine, harness, client, project, model`);
  return {
    ch, kept, reference, clock, file, warnings,
    run: (o: RollupOptions = {}) => rollupDaily(kept, { statePath: file, onWarning: (m) => warnings.push(m), ...o }),
    /** The full computation, then the comparison of both daily tables. */
    async same(o: RollupOptions = {}) {
      const full = await rollupDaily(reference, o);
      expect(await daily("usage_daily")).toEqual(await daily(REFERENCE));
      return full;
    },
    state: () => loadState(file)!,
    edit(change: (s: State) => void) {
      const s = loadState(file)!;
      change(s);
      saveState(file, s);
    },
    async stop() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const READS_SHARES = "groupUniqArray(context_session)";
const FULL = "GROUPING SETS";
const SIGNATURES = "hash_of_all_files";
const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000);

let serial = 0;
/** One line of a session file. Its number `n` makes offset, hash and message new, so a line is only repeated on purpose. */
function line(o: Partial<Line> & { path: string; day: string; at?: number; n?: number }): Line {
  const { day, at = 43_200, n = ++serial, ...rest } = o;
  return {
    machine: "m1", harness: "claude", generation: "g1", byte_offset: n * 100, content_hash: `h${n}`, line_bytes: 100,
    ts: `${day} ${new Date(at * 1000).toISOString().slice(11, 23)}`, session_id: `s-${o.path}`, session_alias: "", project: "tokenlayer",
    cwd: `${FIXTURE_HOME}/Gits/tokenlayer`, type: "assistant", role: "assistant", model: "claude-opus-5-5", message_id: `m${n}`,
    input_tokens: 10, output_tokens: 5, cache_read_tokens: 100, cache_creation_tokens: 1, reasoning_tokens: 0, credits: null,
    raw: JSON.stringify({ type: "assistant", entrypoint: "cli" }), ...rest,
  };
}

test("a stamped fork corrects stored totals once and a copy-only day disappears", async () => {
  const t = await setUp();
  try {
    const path = "/stamped.jsonl", day = recentDay(1), older = recentDay(2);
    const stamp = { harness: "t3", raw: JSON.stringify({ entrypoint: "t3-code" }) };
    const prefix = [line({ path, day: older, ...stamp, byte_offset: 0 }), line({ path, day, ...stamp })];
    await t.ch.insert("session_events", [...prefix, line({ path, day, ...stamp })]);
    expect((await t.run()).rowsWritten).toBe(2);
    await t.same();
    await t.ch.exec(`ALTER TABLE tokenlayer.session_events UPDATE raw = '{"entrypoint":"t3-code","forkedFrom":"old"}'
      WHERE byte_offset <= ${prefix[1]!.byte_offset} SETTINGS mutations_sync=2`);
    // A rule upgrade invalidates the cached origin even though the checksum omits raw.
    t.edit(s => { s.origin = "old rule"; });
    const fixed = await t.run({ full: true });
    expect(fixed.heldGroups).toEqual([]);
    expect(fixed.read).toMatchObject({ mode: "rebuilt", check: "same", fault: false });
    expect(fixed.rows).toMatchObject([{ day, client: "t3-stamped", messages: 1, output_tokens: 5 }]);
    expect(fixed.tombstonesWritten).toBe(1);
    await t.same();
    expect(await t.run()).toMatchObject({ rowsWritten: 0, tombstonesWritten: 0, heldGroups: [] });
  } finally { await t.stop(); }
}, 40_000);

test("a new fork skips its marked prefix even when no original survives in the window", async () => {
  const t = await setUp();
  try {
    const day = recentDay(1);
    await t.ch.insert("session_events", [line({ path: "/other.jsonl", day })]);
    await t.run();
    await t.ch.insert("session_events", [
      line({ path: "/fork.jsonl", day, raw: JSON.stringify({ entrypoint: "cli", forkedFrom: "gone" }) }),
      line({ path: "/fork.jsonl", day, cwd: "", model: "", session_id: "" }),
    ]);
    const changed = await t.run({ full: true });
    expect(changed.read).toEqual({ mode: "changed", pathsRead: 1, check: "same", fault: false });
    expect(changed.rows).toMatchObject([{ messages: 2, sessions: 2, source_paths: 2, output_tokens: 10 }]);
    await t.same();
  } finally { await t.stop(); }
}, 40_000);

test("a run reads only the files that changed, and first fill, late lines, relabelling and lost rows match the full computation", async () => {
  const t = await setUp();
  try {
    const [d1, d3, d20] = [recentDay(1), recentDay(3), recentDay(20)];
    await t.ch.insert("session_events", [
      line({ path: "/a.jsonl", day: d3 }), line({ path: "/a.jsonl", day: d1 }),
      line({ path: "/b.jsonl", day: d1, harness: "codex", type: "session_meta", role: "", message_id: "", raw: JSON.stringify({ payload: { originator: "codex-tui" } }) }),
      line({ path: "/b.jsonl", day: d1, harness: "codex" }),
      line({ path: "/old.jsonl", day: d20 }),
    ]);

    // An existing installation: usage_daily was filled by the full computation. The first run finds nothing to write.
    await rollupDaily(t.kept, {});
    const first = await t.run();
    // The initial fill includes the file from twenty days ago, outside the daily rewrite window.
    expect(first.read).toEqual({ mode: "rebuilt", pathsRead: 3, check: "none", fault: false });
    expect(first.rowsWritten).toBe(0);
    await t.same();
    expect(statSync(t.file).mode & 0o777).toBe(0o600);

    // The second run compares itself with the full computation, once per day.
    expect((await t.run()).read).toEqual({ mode: "changed", pathsRead: 0, check: "same", fault: false });
    expect((await t.run()).read).toEqual({ mode: "changed", pathsRead: 0, check: "none", fault: false });

    // Another file's line reads that file only. So does a new generation of the same lines, which must count once.
    await t.ch.insert("session_events", [line({ path: "/b.jsonl", day: d1, harness: "codex" })]);
    expect((await t.run()).read.pathsRead).toBe(1);
    await t.same();
    await t.ch.exec("INSERT INTO tokenlayer.session_events SELECT * REPLACE('g2' AS generation, now64(3) AS ingested_at) FROM tokenlayer.session_events WHERE path = '/a.jsonl'");
    const replayed = await t.run();
    expect([replayed.read.pathsRead, replayed.rowsWritten]).toEqual([1, 0]);
    await t.same();

    // A line in front of the others names the launcher: the whole file moves to another client on both of its days.
    await t.ch.insert("session_events", [line({ path: "/a.jsonl", day: d1, byte_offset: 0, type: "user", input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, raw: JSON.stringify({ entrypoint: "sdk-cli" }) })]);
    const moved = await t.run();
    expect(moved.read.pathsRead).toBe(1);
    expect(moved.rows.filter((r) => r.client === "claude-code-scripted").map((r) => r.day)).toEqual([d3, d1]);
    await t.same();

    // A session that goes on past midnight: its only new line is in a partition where the file had none, the others are as before.
    await t.ch.insert("session_events", [line({ path: "/a.jsonl", day: recentDay(2) })]);
    const next = await t.run();
    await t.same();
    expect(next.read.pathsRead).toBe(1);

    // Rows that leave without any insert: the session id and folder that later lines took over from them go as well.
    await t.ch.insert("session_events", [line({ path: "/old.jsonl", day: d1, session_id: "", cwd: "", message_id: "", type: "event_msg", role: "token_count", harness: "codex",
      raw: JSON.stringify({ payload: { info: { total_token_usage: { input_tokens: 1 } } } }) })]);
    await t.run();
    await t.same();
    const [part] = await t.ch.queryJSON<{ id: string }>(`SELECT DISTINCT _partition_id AS id FROM tokenlayer.session_events WHERE toDate(ts) = '${d20}'`);
    await t.ch.exec(`ALTER TABLE tokenlayer.session_events DROP PARTITION ID '${part!.id}'`);
    expect((await t.run()).read.pathsRead).toBe(1);
    await t.same();
    expect(t.warnings).toEqual([]);
  } finally { await t.stop(); }
}, 30_000);

test("the scheduled command keeps its state under the home folder, says what it read, and an empty path turns that off", async () => {
  const t = await setUp(true);
  try {
    const home = join(t.file, "..", "..", "home");
    const command = async (args: string[] = [], env: Record<string, string> = {}, complaint = "") => {
      const p = Bun.spawn([process.execPath, "src/usage-daily/main.ts", "rollup", "--days", "7", ...args], {
        stdout: "pipe", stderr: "pipe",
        env: { PATH: process.env.PATH, HOME: home, TOKENLAYER_ENV_FILES: join(home, "none.env"), CLICKHOUSE_URL: t.ch.config.url, CLICKHOUSE_USER: "default", CLICKHOUSE_PASSWORD: "", ...env },
      });
      const [out, err] = [await new Response(p.stdout).text(), await new Response(p.stderr).text()];
      expect(await p.exited).toBe(0);
      if (complaint) expect(err).toContain(complaint);
      else expect(err).toBe("");
      return out.trim();
    };
    await t.ch.insert("session_events", [line({ path: "/a.jsonl", day: recentDay(1) })]);
    const state = join(home, ".local/state/tokenlayer/usage-daily.json");
    expect(await command([], { TOKENLAYER_USAGE_DAILY_STATE: "" })).toEndWith("read=full paths_read=all check=none");
    expect(existsSync(state)).toBe(false);
    expect(await command()).toEndWith("read=rebuilt paths_read=1 check=none");
    expect(existsSync(state)).toBe(true);
    expect(await command()).toEndWith("read=changed paths_read=0 check=same");
    expect(await command()).toEndWith("read=changed paths_read=0 check=none");
    expect(await command(["--full"])).toEndWith("read=changed paths_read=0 check=same");
    await t.same();
    const wrong = loadState(state)!;
    for (const p of wrong.paths.values()) for (const share of p.shares ?? []) share.input_tokens += 7;
    saveState(state, wrong);
    expect(await command(["--full"], {}, "differed from the full computation")).toEndWith("check=different ROLLUP_FAULT");
    await t.same();
  } finally { await t.stop(); }
}, 30_000);

unit("shares and checksums require a shared snapshot on the finished query", () => {
  const sql = sharesSQL([{ machine: "fixture", path: "/a" }], ["p"], recentDay(1));
  expect(sql).toMatch(/\bSETTINGS\b[^;]*\benable_shared_storage_snapshot_in_query\s*=\s*1\s*$/);
});

test("a part arriving before checksums and gone by the next run stops counting", async () => {
  const t = await setUp();
  try {
    const day = recentDay(1), path = "/a.jsonl";
    await t.ch.exec("SYSTEM STOP MERGES tokenlayer.session_events");
    await t.ch.insert("session_events", [line({ path, day }), line({ path, day })]);
    const parts = async () => (await t.ch.queryJSON<{ name: string }>(
      "SELECT name FROM system.parts WHERE database = 'tokenlayer' AND table = 'session_events' AND active"
    )).map(r => r.name);
    const before = await parts();
    const reads: string[] = [];
    t.kept.before = async sql => {
      if (sql.includes(SIGNATURES)) reads.push("parts");
      else if (sql.includes(READS_SHARES)) reads.push("shares");
      else if (sql.includes("FROM tokenlayer.session_events")) {
        reads.push("checksums");
        await t.ch.insert("session_events", [line({ path, day, input_tokens: 1234 })]);
      }
    };
    const first = await refreshShares(t.kept, null, day);
    expect([...first.shares.values()][0]!.shares![0]!.input_tokens).toBe(1254);
    const extra = (await parts()).filter(name => !before.includes(name));
    expect(extra).toHaveLength(1);
    await t.ch.exec(`ALTER TABLE tokenlayer.session_events DROP PART '${extra[0]}'`);
    expect(await parts()).toEqual(before);
    const next = await refreshShares(t.ch, first.state, day);
    expect([...next.shares.values()][0]!.shares![0]!.input_tokens).toBe(20);
    expect(next.pathsRead).toBe(1);
    expect(reads).toEqual(["parts", "checksums", "parts", "shares"]);
    reads.length = 0;
    expect((await refreshShares(t.kept, next.state, day)).pathsRead).toBe(0);
    expect(reads).toEqual(["parts"]);
  } finally { await t.stop(); }
}, 45_000);

test("rows that land while a run reads are in the next run, whatever their ingested_at says", async () => {
  const t = await setUp();
  try {
    const d1 = recentDay(1);
    await t.ch.insert("session_events", [line({ path: "/a.jsonl", day: d1 }), line({ path: "/b.jsonl", day: d1 })]);
    await t.run();
    await t.run();
    // Before each statement of a run in turn: an insert that started two hours ago and lands now.
    for (let at = 0, statements = 1; at < statements; at++) {
      await t.ch.insert("session_events", [line({ path: "/a.jsonl", day: d1 })]);
      let n = 0;
      t.kept.before = async () => {
        if (n++ === at) await t.ch.insert("session_events", [{ ...line({ path: at % 2 ? "/a.jsonl" : `/new-${at}.jsonl`, day: recentDay(at % 4) }), ingested_at: `${d1} 01:00:00.000` }]);
      };
      await t.run();
      t.kept.before = null;
      statements = n;
      await t.run();
      await t.same();
      expect(statements).toBeGreaterThan(6);
    }

    // A part lands between a file's checksum and its read, and is gone before the next run: the partition looks as it did
    // before, and the share was read with that part in it. In a partition of the window, and in an older one that retention cleans up.
    const old = recentDay(12);
    await t.ch.insert("session_events", [line({ path: "/a.jsonl", day: old, byte_offset: 1, session_id: "first" })]);
    await t.run();
    await t.ch.exec("SYSTEM STOP MERGES tokenlayer.session_events");
    const parts = async (day: string) => (await t.ch.queryJSON<{ name: string }>(`SELECT name FROM system.parts WHERE table = 'session_events' AND active AND toDate(min_time) = '${day}' ORDER BY name`)).map((r) => r.name);
    for (const [i, day] of [d1, old].entries()) {
      await t.ch.insert("session_events", [line({ path: "/a.jsonl", day: d1, session_id: "", message_id: `x${i}` })]);
      const before = await parts(day);
      t.kept.before = async (sql) => {
        if (!sql.includes(READS_SHARES)) return;
        t.kept.before = null;
        await t.ch.insert("session_events", [line({ path: "/a.jsonl", day, byte_offset: 2 + i, message_id: `x${i}`, input_tokens: 1234 })]);
      };
      await t.run();
      const extra = (await parts(day)).filter((p) => !before.includes(p));
      expect(extra).toHaveLength(1);
      await t.ch.exec(`ALTER TABLE tokenlayer.session_events DROP PART '${extra[0]}'`);
      expect(await parts(day)).toEqual(before);
      const next = await t.run();
      await t.same();
      expect(next.read.pathsRead).toBe(1);
      expect((await t.run()).read.pathsRead).toBe(0);
    }

    // If it stays, it is in the share already, and does not make the next run read the file again.
    await t.ch.insert("session_events", [line({ path: "/a.jsonl", day: d1 })]);
    t.kept.before = async (sql) => {
      if (!sql.includes(READS_SHARES)) return;
      t.kept.before = null;
      await t.ch.insert("session_events", [line({ path: "/a.jsonl", day: d1 })]);
    };
    expect((await t.run()).read.pathsRead).toBe(1);
    await t.same();
    expect((await t.run()).read.pathsRead).toBe(0);
  } finally { await t.stop(); }
}, 60_000);

test("a run killed at any statement, a statement that fails, a file that cannot be written and two runs at once leave nothing wrong behind", async () => {
  const t = await setUp();
  try {
    const d1 = recentDay(1);
    await t.ch.insert("session_events", [line({ path: "/a.jsonl", day: d1 }), line({ path: "/b.jsonl", day: recentDay(40), harness: "antigravity" })]);
    await t.run();
    await t.run();
    // Killed: nothing gets through any more. Or one statement fails, and the run goes on if it can.
    let wentOn = 0;
    for (const killed of [true, false]) {
      for (let at = 0, n = 0; n >= at; at++) {
        await t.ch.insert("session_events", [line({ path: "/a.jsonl", day: d1 }), line({ path: `/k${at}.jsonl`, day: recentDay(at % 3) })]);
        n = 0;
        let hourly = false;
        t.kept.before = sql => {
          if (killed ? n++ >= at : n++ === at) {
            hourly = sql.includes("usage_hourly");
            throw new Error("killed");
          }
        };
        const done = await t.run().catch((err) => { expect(String(err)).toContain("killed"); });
        t.kept.before = null;
        if (hourly) {
          expect(done?.read.fault).toBe(true);
          expect(t.warnings.at(-1)).toContain("usage_hourly");
        } else if (done && n > at) {
          // It computed everything instead, and published the right rows at once.
          expect(done.read).toEqual({ mode: "full", pathsRead: null, check: "none", fault: true });
          wentOn++;
        }
        if (done) await t.same();
        await t.run();
        await t.same();
      }
    }
    // Table identity, parts on both sides of the checksum read, checksums and files.
    expect(wentOn).toBe(5);
    expect(readdirSync(join(t.file, "..")).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    await t.ch.insert("session_events", [line({ path: "/a.jsonl", day: d1 }), line({ path: "/c.jsonl", day: d1, machine: "m4" })]);
    const both = await Promise.all([t.run(), t.run()]);
    expect(both.map((r) => r.read.pathsRead)).toEqual([2, 2]);
    await t.same();
    expect((await t.run()).read.pathsRead).toBe(0);

    // What a hard kill left behind goes after an hour: only this file's own, and nothing that may still be written.
    const leave = (name: string, age: number) => {
      const file = join(t.file, "..", name);
      writeFileSync(file, "");
      utimesSync(file, hoursAgo(age), hoursAgo(age));
      return name;
    };
    leave(`usage-daily.json.4711.${crypto.randomUUID()}.tmp`, 2);
    const stay = [leave(`usage-daily.json.4712.${crypto.randomUUID()}.tmp`, 0), leave("other.json.1.tmp", 2), leave("usage-daily.json.mine.tmp", 2), "usage-daily.json"];
    await t.run();
    expect(readdirSync(join(t.file, "..")).sort()).toEqual(stay.sort());

    // The state's folder is a file: the rows are published all the same, with a warning.
    writeFileSync(join(t.file, "..", "blocked"), "");
    await t.ch.insert("session_events", [line({ path: "/a.jsonl", day: d1 })]);
    const blocked = await t.run({ statePath: join(t.file, "..", "blocked", "usage-daily.json") });
    expect(blocked.read.mode).toBe("rebuilt");
    expect(t.warnings.some((w) => w.includes("could not write"))).toBe(true);
    await t.same();
  } finally { await t.stop(); }
}, 120_000);

test("a file that is damaged, from other code, for another table or too short a window is not used, and wrong shares are found and replaced", async () => {
  const t = await setUp();
  try {
    const d1 = recentDay(1);
    await t.ch.insert("session_events", [line({ path: "/a.jsonl", day: d1 }), line({ path: "/b.jsonl", day: recentDay(9) })]);
    await t.run();
    await t.run();
    const good = readFileSync(t.file, "utf8");
    for (const bad of ["", good.slice(0, -20), "null", "[]", "{}", JSON.stringify({ ...JSON.parse(good), origin: "other code" })]) {
      writeFileSync(t.file, bad);
      expect((await t.run()).read.mode).toBe("rebuilt");
      await t.same();
    }
    // A longer window than the shares hold, by hand or because the clock went back. A shorter one is fine.
    expect((await t.run({ days: 14 })).read).toMatchObject({ mode: "rebuilt", pathsRead: 2 });
    await t.same({ days: 14 });
    expect((await t.run({ days: 7 })).read.mode).toBe("changed");
    t.clock.days = -10; // Go back beyond even the older shares kept for hours.
    expect((await t.run()).read.mode).toBe("rebuilt");
    await t.same();
    t.clock.days = 0;

    // The table itself was exchanged for another one with the same rows in it.
    await t.ch.exec("CREATE TABLE tokenlayer.exchanged AS tokenlayer.session_events");
    await t.ch.exec("INSERT INTO tokenlayer.exchanged SELECT * FROM tokenlayer.session_events");
    await t.ch.exec("EXCHANGE TABLES tokenlayer.exchanged AND tokenlayer.session_events");
    expect((await t.run()).read.mode).toBe("rebuilt");
    await t.same();

    // Shares that are wrong in a way no signature shows: the next comparison finds them.
    t.edit((s) => { for (const p of s.paths.values()) for (const share of p.shares ?? []) share.input_tokens += 7; });
    const caught = await t.run({ full: true });
    expect(caught.read.check).toBe("different");
    expect(t.warnings.at(-1)).toContain("differed from the full computation");
    await t.same();
    expect((await t.run()).read).toEqual({ mode: "changed", pathsRead: 2, check: "none", fault: false });
    await t.same();

    // The full computation cannot run (its memory limit): the rows of the shares go out, and all files are read again.
    t.kept.before = (sql) => { if (sql.includes(FULL)) throw new Error("MEMORY_LIMIT_EXCEEDED"); };
    expect((await t.run({ full: true })).read.check).toBe("failed");
    expect((await t.run()).read).toMatchObject({ pathsRead: 2, check: "none" });
    t.kept.before = null;
    await t.same();

    // A dry run, one machine and --all neither use nor touch the file.
    const kept = readFileSync(t.file, "utf8");
    for (const o of [{ apply: false }, { machine: "m1" }, { all: true }]) expect((await t.run(o)).read.mode).toBe("full");
    expect(readFileSync(t.file, "utf8")).toBe(kept);
  } finally { await t.stop(); }
}, 60_000);

test("the daily comparison finds wrong shares also while lines arrive, says when it could not decide, and does not come back every run", async () => {
  const t = await setUp();
  try {
    const d1 = recentDay(1);
    const add = (path: string, project: string) => t.ch.insert("session_events", [line({ path, day: d1, cwd: `${FIXTURE_HOME}/Gits/${project}` })]);
    const spoil = () => t.edit((s) => { for (const p of s.paths.values()) if (p.path.startsWith("/quiet")) for (const share of p.shares ?? []) share.input_tokens += 7; });
    await add("/quiet-a.jsonl", "tokenlayer");
    await add("/quiet-b.jsonl", "brainlayer");
    // Stay on one Jerusalem day even if midnight falls between runs. UTC fixture dates can be a day behind.
    t.clock.at = Date.now();
    const { todayIl } = await t.run();
    const yesterday = addDays(todayIl, -1);
    expect((await t.run()).read.check).toBe("same");

    // New files in both rows, before each of the first `rounds` full computations and again after it.
    let n = 0;
    const disturb = (rounds: number) => {
      let full = 0, afterFull = false;
      t.kept.before = async (sql) => {
        if (sql.includes(FULL)) {
          full++;
          afterFull = true;
        } else if (afterFull && sql.includes(SIGNATURES)) {
          afterFull = false;
        } else return;
        if (full <= rounds) for (const project of ["tokenlayer", "brainlayer"]) await add(`/new-${++n}.jsonl`, project);
      };
      return () => { t.kept.before = null; return full; };
    };
    spoil();
    let stop = disturb(1);
    const found = (await t.run({ full: true })).read;
    expect(stop()).toBeLessThan(3);
    expect(found.check).toBe("different");
    expect(found.fault).toBe(true);
    expect((await t.run()).read.pathsRead).toBe(6);
    await t.same();

    stop = disturb(1);
    expect((await t.run({ full: true })).read).toMatchObject({ check: "same", fault: false });
    expect(stop()).toBe(2);
    await t.run();
    await t.same();

    // It never gets quiet: three times, then not decided. The day stays unchecked, and the next hour is left alone.
    t.edit((s) => { s.checkedDay = yesterday; s.triedAt = null; });
    spoil();
    stop = disturb(9);
    expect((await t.run()).read).toMatchObject({ check: "undecided", fault: false });
    expect(stop()).toBe(3);
    expect(t.state().checkedDay).toBe(yesterday);
    expect((await t.run()).read.check).toBe("none");
    t.edit((s) => { s.checkedDay = addDays(todayIl, -2); s.triedAt = hoursAgo(1.1).toISOString(); });
    stop = disturb(9);
    expect((await t.run()).read).toMatchObject({ check: "undecided", fault: true });
    stop();
    t.edit((s) => { s.triedAt = hoursAgo(1.1).toISOString(); });
    expect((await t.run()).read).toMatchObject({ check: "different", fault: true });
    await t.run();
    await t.same();

    // The refresh after the full computation fails: its rows go out, and this comparison waits an hour as well.
    t.edit((s) => { s.checkedDay = yesterday; s.triedAt = null; });
    let full = false;
    t.kept.before = async (sql) => {
      if (sql.includes(FULL)) { full = true; await add("/late.jsonl", "tokenlayer"); }
      else if (full && sql.includes(SIGNATURES)) throw new Error("no answer");
    };
    expect((await t.run()).read).toMatchObject({ check: "failed", fault: true });
    t.kept.before = null;
    await t.same();
    expect((await t.run()).read).toMatchObject({ check: "none", fault: false });
    // A clock that went back does not put it off.
    t.edit((s) => { s.triedAt = hoursAgo(-5).toISOString(); });
    expect((await t.run()).read.check).toBe("same");
    await t.same();
  } finally { await t.stop(); }
}, 60_000);

test("lines corrected in place are read again, whichever stored column of the rule was changed", async () => {
  const t = await setUp();
  try {
    const d1 = recentDay(1);
    const total = (n: number) => JSON.stringify({ payload: { info: { total_token_usage: { input_tokens: n } } } });
    await t.ch.insert("session_events", [
      line({ path: "/a.jsonl", day: d1, message_id: "one" }), line({ path: "/a.jsonl", day: d1, message_id: "two" }),
      ...[1, 2].map((n) => line({ path: "/b.jsonl", day: d1, harness: "codex", type: "event_msg", role: "token_count", message_id: "", raw: total(n) })),
    ]);
    await t.run();
    await t.run();
    const changes: [path: string, set: string][] = [
      ...["input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens", "reasoning_tokens"].map((c): [string, string] => ["/a.jsonl", `${c} = 77`]),
      ["/a.jsonl", "model = 'model-b'"], ["/a.jsonl", "message_id = 'one'"], ["/a.jsonl", "session_id = 'other'"], ["/a.jsonl", `cwd = '${FIXTURE_HOME}/Gits/brainlayer'`],
      ["/b.jsonl", `raw = '${total(2)}'`], ["/b.jsonl", "role = 'other'"], ["/b.jsonl", "type = 'other'"],
    ];
    for (const [path, set] of changes) {
      await t.ch.exec(`ALTER TABLE tokenlayer.session_events UPDATE ${set} WHERE path = '${path}' SETTINGS mutations_sync = 2`);
      expect([set, (await t.run()).read.pathsRead]).toEqual([set, 1]);
      await t.same();
    }
  } finally { await t.stop(); }
}, 60_000);

test("a read of many files with long names, or of files with many lines, stays under the server's limits", async () => {
  const t = await setUp();
  try {
    const d1 = recentDay(1);
    await t.ch.insert("session_events", Array.from({ length: 700 }, (_, i) => line({ path: `/${"x".repeat(150)}/it's ${i}.jsonl`, day: d1 })));
    for (const path of ["/y-1.jsonl", "/y-2.jsonl"]) {
      await t.ch.exec(`INSERT INTO tokenlayer.session_events (machine, harness, path, byte_offset, content_hash, ts, type, input_tokens)
        SELECT 'm1', 'claude', '${path}', number, toString(number), toDateTime64('${d1} 10:00:00', 3, 'UTC'), 'assistant', 1 FROM numbers(150000)`);
    }
    // One of the reads fails: that run computes everything and leaves the state as it was, and the next one makes it good.
    const reads: string[] = [];
    let fail = true;
    t.kept.before = (sql) => {
      if (!sql.includes(READS_SHARES)) return;
      reads.push(sql);
      if (fail && reads.length === 2) throw new Error("no answer");
    };
    expect((await t.run()).read).toEqual({ mode: "full", pathsRead: null, check: "none", fault: true });
    expect(existsSync(t.file)).toBe(false);
    await t.same();
    fail = false;
    reads.length = 0;
    expect((await t.run()).read).toEqual({ mode: "rebuilt", pathsRead: 702, check: "none", fault: false });
    await t.same();
    const longest = Math.max(...reads.map((sql) => Buffer.byteLength(sql)));
    expect(longest).toBeGreaterThan(130_000);
    expect(longest).toBeLessThan(262_144);
    expect(reads.map((sql) => ["/y-1", "/y-2"].filter((p) => sql.includes(p)).length)).not.toContain(2);
    expect(reads.length).toBeLessThan(8);
  } finally { await t.stop(); }
}, 60_000);

test("files are cut into reads of at most 250,000 lines and of the longest statement allowed, each file whole and once", () => {
  const path = (i: number, rows: number) => ({ machine: "m1", path: `/${String(i).padStart(5, "0")}`, seen: { a: ["1", recentDay(1), rows] as [string, string, number] }, shares: null });
  const paths = [...Array.from({ length: 2000 }, (_, i) => path(i, 10)), path(9000, 900_000), path(9001, 200_000), path(9002, 60_000)];
  const statement = (batch: readonly { path: string }[]) => batch.map((p) => p.path).join();
  const cut = batches([...paths].reverse(), statement, 1000);
  expect(cut.flat().map((p) => p.path)).toEqual(paths.map((p) => p.path));
  expect(cut.slice(-3).map((b) => b.length)).toEqual([1, 1, 1]);
  for (const b of cut) expect(statement(b).length).toBeLessThanOrEqual(1000);
  expect(batches(paths.slice(0, 3), statement, 1)).toHaveLength(3);
  expect(batches([], statement, 1000)).toEqual([]);
});

/** Small, seeded and good enough to pick events: the same seed gives the same run on every machine. */
function random(seed: number) {
  let s = seed;
  const next = () => {
    s = (s + 0x6d2b79f5) | 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { int, pick: <T>(all: readonly T[]) => all[int(all.length)]!, chance: (p: number) => next() < p };
}

const STEPS = 40;
for (const seed of [1, 2]) {
  test(`random events, seed ${seed}: both daily tables hold the same rows after every run`, () => randomEvents(seed), 120_000); // 36 to 57 s on GitHub, over 60 on a slow machine.
}

async function randomEvents(seed: number) {
  const t = await setUp();
  const r = random(seed);
  let n = 0;
  const log: string[] = [];
  try {
    const files = Array.from({ length: 14 }, (_, i) => ({
      machine: i % 3 ? "m1" : "m4",
      kind: (["claude", "t3", "codex", "antigravity", "kiro"] as const)[i % 5]!,
      path: i % 7 === 4 ? `/p${i}/antigravity-acp/brain/s${i}/.system_generated/logs/transcript.jsonl` : `/-Users-example-Gits-golems/it's ${i}.jsonl`,
    }));
    type File = (typeof files)[number];
    const folders = ["", "", `${FIXTURE_HOME}/Gits/tokenlayer`, `${FIXTURE_HOME}/Gits/brainlayer.wt`, `${FIXTURE_HOME}/.t3/worktrees/Gits/w1/voicelayer`, "/elsewhere"];
    const lines = (f: File, n: number, maxAge: number): Line[] => Array.from({ length: n }, () => {
      const token = f.kind === "codex" && r.chance(0.7);
      const meta = f.kind === "codex" && !token && r.chance(0.5);
      const entrypoint = r.pick(["", "", "cli", "sdk-cli", "sdk-ts", "t3-code"]);
      const originator = r.pick(["codex-tui", "codex_exec", "T3 Code", "Codex Desktop"]);
      return line({
        n: ++n, machine: f.machine, path: f.path, harness: f.kind, day: recentDay(r.int(maxAge)), at: r.int(86_400),
        byte_offset: r.int(5000), generation: `g${r.int(2)}`, session_id: r.pick(["", "shared", `s-${f.path}`]), cwd: r.pick(folders),
        model: r.pick([null, "model-a", "model-b"]), message_id: token ? "" : r.pick(["", "", "m1", "m2", "m3"]),
        type: token ? "event_msg" : meta ? "session_meta" : f.kind === "kiro" ? "kiro:usage_summary" : "assistant",
        role: token ? "token_count" : "assistant",
        input_tokens: r.pick([null, 0, 3, 50]), output_tokens: r.int(40), cache_read_tokens: r.int(900), cache_creation_tokens: r.pick([null, 4]), reasoning_tokens: r.int(3),
        raw: token ? JSON.stringify({ payload: { info: { total_token_usage: { input_tokens: r.int(4) } } } })
          : meta ? JSON.stringify({ payload: { originator } }) : JSON.stringify(entrypoint ? { entrypoint } : {}),
      });
    });
    const add = (rows: Line[], extra: Record<string, unknown> = {}) => t.ch.insert("session_events", rows.map((row) => ({ ...row, ...extra })));
    const partitions = async () => (await t.ch.queryJSON<{ id: string }>("SELECT DISTINCT partition_id AS id FROM system.parts WHERE table = 'session_events' AND active ORDER BY id")).map((p) => p.id);
    let copy = false;

    const events: Record<string, () => Promise<unknown>> = {
      "new lines": () => add(lines(r.pick(files), 1 + r.int(4), 3)),
      "new lines in several files": () => add([...lines(r.pick(files), 3, 2), ...lines(r.pick(files), 3, 2)]),
      "late lines for old days": () => add(lines(r.pick(files), 3, 25)),
      "a Mac that slept": () => add(files.filter((f) => f.machine === "m4").flatMap((f) => lines(f, 4, 9))),
      "an insert that started long ago": () => add(lines(r.pick(files), 2, 3), { ingested_at: `${recentDay(r.int(20))} 03:00:00.000` }),
      "a file under a new generation": async () => {
        const f = r.pick(files);
        const harness = f.kind === "claude" || f.kind === "t3" ? r.pick(["claude", "t3"]) : f.kind;
        await t.ch.exec(`INSERT INTO tokenlayer.session_events SELECT * REPLACE('g${3 + r.int(3)}' AS generation, '${harness}' AS harness, now64(3) AS ingested_at)
          FROM tokenlayer.session_events WHERE path = '${f.path.replaceAll("'", "\\'")}' AND machine = '${f.machine}'`);
      },
      "retention drops the oldest day": async () => {
        const [id] = await partitions();
        if (id) await t.ch.exec(`ALTER TABLE tokenlayer.session_events DELETE WHERE _partition_id = '${id}' AND harness != 'antigravity' SETTINGS mutations_sync = 2`);
      },
      "one part disappears": async () => {
        const parts = await t.ch.queryJSON<{ name: string }>("SELECT name FROM system.parts WHERE table = 'session_events' AND active ORDER BY partition_id, name LIMIT 5");
        if (parts.length) await t.ch.exec(`ALTER TABLE tokenlayer.session_events DROP PART '${r.pick(parts).name}'`);
      },
      "merges": () => t.ch.exec("OPTIMIZE TABLE tokenlayer.session_events FINAL"),
      "the clock steps": async () => { t.clock.days = r.int(4) - 1; },
      "the state is lost": async () => { rmSync(t.file, { force: true }); },
      "the state is copied, or an old copy comes back": async () => {
        if (copy) copyFileSync(`${t.file}.copy`, t.file);
        else if (existsSync(t.file)) copyFileSync(t.file, `${t.file}.copy`);
        copy = !copy;
      },
      "a run is killed": async () => {
        await add(lines(r.pick(files), 3, 5));
        let left = r.int(14);
        t.kept.before = () => { if (left-- <= 0) throw new Error("killed"); };
        await t.run({ full: r.chance(0.3) }).catch((err) => { if (!String(err).includes("killed")) throw err; });
        t.kept.before = null;
      },
      "one statement fails": async () => {
        await add(lines(r.pick(files), 3, 5));
        let left = r.int(14);
        t.kept.before = () => { if (left-- === 0) throw new Error("killed"); };
        await t.run({ full: r.chance(0.3) }).catch((err) => { if (!String(err).includes("killed")) throw err; });
        t.kept.before = null;
      },
      "lines come and go while a run reads": async () => {
        const f = r.pick(files);
        const parts = async () => (await t.ch.queryJSON<{ name: string }>("SELECT name FROM system.parts WHERE table = 'session_events' AND active")).map((p) => p.name);
        await t.ch.exec("SYSTEM STOP MERGES tokenlayer.session_events");
        await add(lines(f, 2, 3));
        const before = await parts();
        t.kept.before = async (sql) => {
          if (!sql.includes(READS_SHARES)) return;
          t.kept.before = null;
          await add(lines(f, 6, 3));
        };
        await t.run();
        t.kept.before = null;
        for (const p of (await parts()).filter((name) => !before.includes(name))) await t.ch.exec(`ALTER TABLE tokenlayer.session_events DROP PART '${p}'`);
        await t.ch.exec("SYSTEM START MERGES tokenlayer.session_events");
      },
      "a repair in place": () => t.ch.exec(`ALTER TABLE tokenlayer.session_events UPDATE output_tokens = ifNull(output_tokens, 0) + 1
        WHERE path = '${r.pick(files).path.replaceAll("'", "\\'")}' SETTINGS mutations_sync = 2`),
      "two runs at once": async () => {
        await add(lines(r.pick(files), 3, 5));
        await Promise.all([t.run(), t.run()]);
      },
      "lines land while a run reads": async () => {
        await add(lines(r.pick(files), 2, 5));
        let left = r.int(9);
        t.kept.before = async () => { if (left-- === 0) await add(lines(r.pick(files), 3, 12), { ingested_at: `${recentDay(1)} 00:00:00.000` }); };
        await t.run({ full: r.chance(0.3) });
        t.kept.before = null;
      },
      "backfill-daily writes beside it": async () => {
        const day = recentDay(r.int(32));
        const row: UsageDailyRow = { day, machine: "m1", harness: r.pick(["claude", "t3"]), client: "t3-code", project: r.pick(["tokenlayer", "Gits"]), model: "model-a",
          sessions: 1, messages: 1, input_tokens: r.int(60), output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0, source: "backfill", source_paths: 1 };
        for (const client of [t.kept, t.reference]) {
          const existing = await readExistingDaily(client, { machine: "m1", minDay: day, maxDay: day });
          await writeDailyDiff(client, [row], { kind: "backfill", machine: "m1", sourcePaths: 1, existing, shouldTombstone: (p) => p.project === row.project });
        }
      },
      "--all": async () => { await t.run({ all: true }); await t.same({ all: true }); },
      "nothing": async () => {},
    };
    await add(files.flatMap((f) => lines(f, 6, 12)));
    const names = Object.keys(events);
    let read = 0;
    for (let step = 0; step < STEPS; step++) {
      // Every event at least once, in an order of the seed's own; then any.
      const name = step < names.length ? names[(step * 11 + seed * 5) % names.length]! : r.pick(names);
      log.push(name);
      await events[name]!();
      const o = { days: r.chance(0.1) ? 10 : 7, full: r.chance(0.25) };
      const result = await t.run(o);
      if (result.read.mode === "changed") read += result.read.pathsRead!;
      // Its own comparison with the full computation must never find a difference either.
      expect(result.read.check).not.toBe("different");
      await t.same({ days: o.days });
    }
    // A statement that was made to fail is reported; nothing else may be.
    expect(t.warnings.filter((w) => !w.endsWith(": killed"))).toEqual([]);
    expect(read).toBeGreaterThan(0);
    expect(new Set(log).size).toBe(names.length);
  } catch (err) {
    throw new Error(`seed ${seed}, step ${log.length}, after: ${log.join(" > ")}\n${err instanceof Error ? err.stack : String(err)}`);
  } finally { await t.stop(); }
}
