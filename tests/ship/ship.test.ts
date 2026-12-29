import { fetchTo } from "../support/fetch-to";
import { FIXTURE_HOME, recentDay } from "../support/recent-day";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClickHouse } from "../../src/lib/clickhouse";
import { RetryingClickHouse } from "../../src/lib/clickhouse-retry";
import { toClickHouseTime } from "../../src/lib/time";
import { shipOnce, type ShipOptions } from "../../src/ship/ship";
import { loadState, saveState } from "../../src/ship/state";

type Row = Record<string, unknown>;

function fakeClickHouse() {
  const rows: Row[] = [];
  const tokens: string[] = [];
  let fail = false;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.text();
      if (fail) return new Response("down", { status: 503 });
      tokens.push(url.searchParams.get("insert_deduplication_token") ?? "");
      for (const l of body.split("\n")) if (l) rows.push(JSON.parse(l));
      return new Response("");
    },
  });
  return {
    server,
    rows,
    tokens,
    setFail: (v: boolean) => (fail = v),
    client: new ClickHouse({ url: `http://127.0.0.1:${server.port}`, user: "u", password: "p", database: "tokenlayer" }),
  };
}

const claudeLine = (i: number, entrypoint = "cli") =>
  JSON.stringify({ type: "user", sessionId: "s-1", cwd: `${FIXTURE_HOME}/Gits/golems`, entrypoint, timestamp: `${recentDay(3)}T08:00:0${i}.000Z`, message: { role: "user", content: `m${i}` } });
const codexMeta = (originator: string) =>
  JSON.stringify({ timestamp: `${recentDay(3)}T08:00:00.000Z`, type: "session_meta", payload: { id: "c-1", cwd: `${FIXTURE_HOME}/Gits/brainlayer`, originator } });

let root: string;
let db: ReturnType<typeof fakeClickHouse>;
let opts: ShipOptions;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tokenlayer-ship-"));
  mkdirSync(join(root, "claude", "-Users-u-Gits-golems", "s-1", "subagents"), { recursive: true });
  mkdirSync(join(root, "codex", "2026", "10", "28"), { recursive: true });
  db = fakeClickHouse();
  opts = {
    machine: "m4",
    roots: [
      { kind: "claude", dir: join(root, "claude") },
      { kind: "codex", dir: join(root, "codex") },
    ],
    clickhouse: db.client,
    statePath: join(root, "state", "ship-state.json"),
    rateBytesPerSec: 0,
  };
});
afterEach(() => {
  db.server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const claudeFile = () => join(root, "claude", "-Users-u-Gits-golems", "s-1.jsonl");
const codexFile = () => join(root, "codex", "2026", "10", "28", "rollout-a.jsonl");

// Prove admission defers the retry, then exercise the original recovery contract.
async function afterFileBackoff(options: ShipOptions, path: string) {
  if (!options.fileFailureBackoff) return;
  const nextRetryAt = loadState(options.statePath).failures![path].nextRetryAt;
  options.now = () => nextRetryAt - 1;
  const insert = spyOn(options.clickhouse, "insert");
  try {
    expect(await shipOnce(options)).toMatchObject({ lines: 0, resets: 0, deferred: 1 });
    expect(insert).not.toHaveBeenCalled();
  } finally { insert.mockRestore(); }
  options.now = () => nextRetryAt + 1;
}

describe("shipOnce", () => {
  test("an impossible epoch keeps its raw line and the next event reaches the checkpoint", async () => {
    const now = Date.now();
    const lines = [now * 1e6, new Date(now).toISOString()].map(timestamp => JSON.stringify({ type: "user", timestamp }));
    const body = lines.join("\n") + "\n";
    writeFileSync(claudeFile(), body);
    await shipOnce(opts);
    expect(db.rows.map(r => r.raw)).toEqual(lines.map(line => line + "\n"));
    expect(db.rows.map(r => r.ts)).toEqual([toClickHouseTime(0), toClickHouseTime(now)]);
    expect(loadState(opts.statePath).files[claudeFile()].offset).toBe(Buffer.byteLength(body));
  });

  test("dates outside DateTime64 use the unreadable timestamp fallback for both numbers and text", async () => {
    const now = Date.now();
    const times = [now * 10, now * 1000, -now * 2].flatMap(ms => [ms, new Date(ms).toISOString()]);
    times.push(now);
    const body = times.map(timestamp => JSON.stringify({ type: "user", timestamp }) + "\n").join("");
    writeFileSync(claudeFile(), body);
    await shipOnce(opts);
    expect(db.rows.map(r => r.ts)).toEqual(times.map(t => toClickHouseTime(t === now ? now : 0)));
    expect(loadState(opts.statePath).files[claudeFile()].offset).toBe(Buffer.byteLength(body));
  });

  const cloudLine = JSON.stringify({ type: "user", client_platform: "synthetic-cloud-platform", sessionId: "cse_synthetic", session_id: "cse_other", message: { role: "user", content: [] } });
  test("cloud fresh shipping, appends, checkpoint loss and full state loss retain harness and identity", async () => {
    writeFileSync(claudeFile(), `${cloudLine}\n`);
    expect((await shipOnce(opts)).lines).toBe(1);
    const first = { ...db.rows[0] };
    expect(first.harness).toBe("claude-cloud");
    expect(loadState(opts.statePath).files[claudeFile()].harnessDecided).toBe(true);
    expect((await shipOnce(opts)).lines).toBe(0);
    appendFileSync(claudeFile(), `${cloudLine}\n`);
    expect((await shipOnce(opts)).lines).toBe(1);
    expect(db.rows.at(-1)).toMatchObject({ harness: "claude-cloud", generation: first.generation, byte_offset: cloudLine.length + 1 });
    for (const fullLoss of [false, true]) {
      rmSync(opts.statePath);
      if (fullLoss) rmSync(`${opts.statePath}.generations`);
      const before = db.rows.length;
      expect((await shipOnce(opts)).lines).toBe(2);
      expect(db.rows.slice(before).map(r => r.harness)).toEqual(["claude-cloud", "claude-cloud"]);
      expect(db.rows[before]).toEqual(first);
    }
  });
  test.each(["legacy-cloud", "undecided-prelude"])("%s checkpoint skips untouched files, then corrects all rows on cloud append", async (mode) => {
    const initial = mode === "legacy-cloud" ? cloudLine : JSON.stringify({ type: "queue-operation" });
    writeFileSync(claudeFile(), `${initial}\n`);
    await shipOnce(opts);
    const state = loadState(opts.statePath);
    const cp = state.files[claudeFile()];
    const generation = cp.generation;
    cp.harnessDecided = false;
    cp.parser.harness = "claude";
    saveState(opts.statePath, state);
    saveState(`${opts.statePath}.generations`, state);
    expect((await shipOnce(opts)).lines).toBe(0);
    expect(loadState(opts.statePath).files[claudeFile()].parser.harness).toBe("claude");
    const before = db.rows.length;
    appendFileSync(claudeFile(), `${cloudLine}\n`);
    expect(await shipOnce(opts)).toMatchObject({ lines: 2, resets: 1 });
    expect(db.rows.slice(before).map(r => [r.byte_offset, r.harness, r.generation])).toEqual([
      [0, "claude-cloud", generation], [initial.length + 1, "claude-cloud", generation],
    ]);
    expect(db.tokens.at(-1)).not.toBe(db.tokens[0]);
    expect(loadState(opts.statePath).files[claudeFile()].harnessDecided).toBe(true);
  });
  test("version-only CLI evidence remains undecided so late T3 still reclassifies", async () => {
    writeFileSync(claudeFile(), `${JSON.stringify({ ...JSON.parse(cloudLine), version: "1.2.3" })}\n`);
    await shipOnce(opts);
    expect(db.rows[0].harness).toBe("claude");
    expect(loadState(opts.statePath).files[claudeFile()].harnessDecided).toBe(false);
    appendFileSync(claudeFile(), `${claudeLine(2, "sdk-ts")}\n`);
    expect(await shipOnce(opts)).toMatchObject({ lines: 2, resets: 1 });
    expect(db.rows.slice(1).map(r => r.harness)).toEqual(["t3", "t3"]);
  });
  test("content hashes cover exact source bytes including LF, before decoding or redaction", async () => {
    const sources = [Buffer.from('{"email":"one@example.invalid"}\r\n'),
      Buffer.from('{"email":"two@example.invalid"}\r\n'), Buffer.from([0xff, 0x0a]), Buffer.from([0xfe, 0x0a])];
    writeFileSync(claudeFile(), Buffer.concat(sources));
    await shipOnce(opts);
    expect(db.rows.map((r) => r.content_hash)).toEqual(sources.map((b) => createHash("sha256").update(b).digest("hex")));
    expect(db.rows[0].raw).toBe(sources[0].toString());
    expect(db.rows[1].raw).toBe(sources[1].toString());
  });

  test("ships complete lines from both roots with machine, harness, path and byte offset", async () => {
    writeFileSync(claudeFile(), `${claudeLine(1)}\n${claudeLine(2)}\n{"partial":`);
    writeFileSync(join(root, "claude", "-Users-u-Gits-golems", "s-1", "subagents", "agent-x.jsonl"), `${claudeLine(3, "sdk-ts")}\n`);
    writeFileSync(codexFile(), `${codexMeta("T3 Code")}\n`);
    writeFileSync(join(root, "claude", "-Users-u-Gits-golems", "notes.md"), "ignored\n");

    const r = await shipOnce(opts);
    expect(r.lines).toBe(4);
    const byPath = Object.fromEntries(db.rows.map((row) => [`${row.path}@${row.byte_offset}`, row]));
    expect(byPath[`${claudeFile()}@0`]).toMatchObject({ machine: "m4", harness: "claude", session_id: "s-1", project: "golems" });
    expect(byPath[`${claudeFile()}@${claudeLine(1).length + 1}`]).toBeDefined();
    const sub = db.rows.find((row) => String(row.path).includes("agent-x"));
    expect(sub?.harness).toBe("t3");
    const cx = db.rows.find((row) => row.path === codexFile());
    expect(cx).toMatchObject({ harness: "t3", session_id: "c-1", project: "brainlayer", line_bytes: codexMeta("T3 Code").length + 1 });
    expect(db.rows.some((row) => String(row.raw).includes("partial"))).toBe(false);
    expect(existsSync(opts.statePath)).toBe(true);
  });

  test("a re-run with the checkpoint inserts nothing", async () => {
    writeFileSync(claudeFile(), `${claudeLine(1)}\n`);
    await shipOnce(opts);
    const before = db.rows.length;
    const again = await shipOnce(opts);
    expect(again.lines).toBe(0);
    expect(db.rows.length).toBe(before);
  });

  test("a completed partial line is shipped at its original offset, once", async () => {
    writeFileSync(claudeFile(), `${claudeLine(1)}\n{"type":"user",`);
    await shipOnce(opts);
    appendFileSync(claudeFile(), `"sessionId":"s-1"}\n`);
    await shipOnce(opts);
    expect(db.rows.map((r) => r.byte_offset)).toEqual([0, claudeLine(1).length + 1]);
  });

  test("truncation restarts the file from offset 0", async () => {
    writeFileSync(claudeFile(), `${claudeLine(1)}\n${claudeLine(2)}\n`);
    await shipOnce(opts);
    writeFileSync(claudeFile(), `${claudeLine(5)}\n`);
    const r = await shipOnce(opts);
    expect(r.lines).toBe(1);
    expect(db.rows.at(-1)).toMatchObject({ byte_offset: 0 });
    expect(String(db.rows.at(-1)!.raw)).toContain("m5");
  });

  test("rotation (new inode or rewritten head) restarts the file from offset 0", async () => {
    writeFileSync(claudeFile(), `${claudeLine(1)}\n`);
    await shipOnce(opts);
    const tmp = `${claudeFile()}.new`;
    writeFileSync(tmp, `${claudeLine(7)}\n${claudeLine(8)}\n`);
    renameSync(tmp, claudeFile());
    const r = await shipOnce(opts);
    expect(r.lines).toBe(2);
    expect(String(db.rows.find((row) => row.byte_offset === 0 && String(row.raw).includes("m7"))?.raw)).toContain("m7");
  });

  test("files untouched since --since and without a checkpoint are skipped", async () => {
    writeFileSync(claudeFile(), `${claudeLine(1)}\n`);
    const old = new Date(`${recentDay(40)}T00:00:00Z`);
    utimesSync(claudeFile(), old, old);
    writeFileSync(codexFile(), `${codexMeta("codex_exec")}\n`);
    const r = await shipOnce({ ...opts, sinceMs: Date.parse(`${recentDay(10)}T00:00:00Z`) });
    expect(r.lines).toBe(1);
    expect(db.rows[0].harness).toBe("codex");
  });

  test.each([false, true])("an insert failure does not advance the checkpoint; the retry reuses the dedup token; backoff=%s", async (fileFailureBackoff) => {
    opts.fileFailureBackoff = fileFailureBackoff;
    writeFileSync(claudeFile(), `${claudeLine(1)}\n`);
    db.setFail(true);
    await expect(shipOnce(opts)).rejects.toThrow();
    db.setFail(false);
    await afterFileBackoff(opts, claudeFile());
    const r = await shipOnce(opts);
    expect(r.lines).toBe(1);
    expect(db.rows).toHaveLength(1);
    const token = db.tokens[0];
    rmSync(opts.statePath);
    await shipOnce(opts);
    expect(db.tokens[1]).toBe(token);
  });

  test.each([false, true])("an insert failure on an append resumes from the acknowledged checkpoint, not from offset 0; backoff=%s", async (fileFailureBackoff) => {
    opts.fileFailureBackoff = fileFailureBackoff;
    // R8: the write-ahead journal runs ahead of the checkpoint on every failed insert. Replaying the whole
    // file from 0 re-inserted ~2.5M rows (22% of session_events) after M4 DNS blips.
    const head = `${claudeLine(1)}\n${claudeLine(2)}\n`;
    writeFileSync(claudeFile(), head);
    expect((await shipOnce(opts)).lines).toBe(2);
    const generation = db.rows[0].generation;
    appendFileSync(claudeFile(), `${claudeLine(3)}\n`);
    db.setFail(true);
    await expect(shipOnce(opts)).rejects.toThrow();
    db.setFail(false);
    await afterFileBackoff(opts, claudeFile());
    expect(loadState(`${opts.statePath}.generations`).files[claudeFile()].offset).toBeGreaterThan(loadState(opts.statePath).files[claudeFile()].offset);
    const before = db.rows.length;
    expect(await shipOnce(opts)).toMatchObject({ lines: 1, resets: 0 });
    expect(db.rows.slice(before).map(r => [r.byte_offset, r.generation])).toEqual([[Buffer.byteLength(head), generation]]);
    appendFileSync(claudeFile(), `${claudeLine(4)}\n`);
    expect((await shipOnce(opts)).lines).toBe(1);
    expect(db.rows.slice(before).map(r => JSON.parse(String(r.raw)).message.content)).toEqual(["m3", "m4"]);
  });

  test.each([false, true])("a journal ahead of an acknowledged checkpoint whose prefix no longer verifies still replays from 0; backoff=%s", async (fileFailureBackoff) => {
    opts.fileFailureBackoff = fileFailureBackoff;
    writeFileSync(claudeFile(), `${claudeLine(1)}\n${claudeLine(2)}\n`);
    await shipOnce(opts);
    appendFileSync(claudeFile(), `${claudeLine(3)}\n`);
    db.setFail(true);
    await expect(shipOnce(opts)).rejects.toThrow();
    db.setFail(false);
    await afterFileBackoff(opts, claudeFile());
    const state = loadState(opts.statePath);
    state.files[claudeFile()].fingerprint = "0".repeat(64);
    saveState(opts.statePath, state);
    const before = db.rows.length;
    expect((await shipOnce(opts)).lines).toBe(3);
    expect(db.rows.slice(before).map(r => r.byte_offset)).toEqual([0, claudeLine(1).length + 1, 2 * (claudeLine(1).length + 1)]);
  });

  // R9: the M4 lost DNS for the hub in bursts. A blip must not fail the insert, and an outage must not
  // walk every file's write-ahead journal past its checkpoint.
  const dnsFailure = (() => Promise.reject(Object.assign(new Error("getaddrinfo ENOTFOUND hub.example"), { code: "ENOTFOUND" }))) as unknown as typeof fetch;
  // What else runs in this process (a pre-warmed ClickHouse polling /ping) neither counts nor uses up a planned failure.
  const strayFetches = () => Promise.all([fetch("data:,stray"), fetch("data:,stray")]);
  test("a DNS blip on an insert is retried inside the pass: nothing fails and nothing re-ships", async () => {
    const quick = { ...opts, clickhouse: new RetryingClickHouse(db.client.config, [1, 1, 1]) };
    writeFileSync(claudeFile(), `${claudeLine(1)}\n${claudeLine(2)}\n`);
    expect((await shipOnce(quick)).lines).toBe(2);
    appendFileSync(claudeFile(), `${claudeLine(3)}\n`);
    const store = fetchTo(db.client.config.url, call => call <= 2 ? dnsFailure : undefined);
    try {
      await strayFetches();
      expect(await shipOnce(quick)).toMatchObject({ lines: 1, resets: 0 });
      expect(store.calls).toHaveLength(3);
    } finally { store.restore(); }
    expect(loadState(`${opts.statePath}.generations`).files[claudeFile()].offset).toBe(loadState(opts.statePath).files[claudeFile()].offset);
    expect(db.rows.map(r => r.byte_offset)).toEqual([0, claudeLine(1).length + 1, 2 * (claudeLine(1).length + 1)]);
  });

  test("a store that stays unreachable stops the pass at the first file, so no other journal runs ahead", async () => {
    const quick = { ...opts, clickhouse: new RetryingClickHouse(db.client.config, [1, 1]) };
    writeFileSync(claudeFile(), `${claudeLine(1)}\n`);
    writeFileSync(codexFile(), `${codexMeta("codex_cli_rs")}\n`);
    await shipOnce(quick);
    appendFileSync(claudeFile(), `${claudeLine(2)}\n`);
    appendFileSync(codexFile(), `${codexMeta("codex_cli_rs")}\n`);
    const store = fetchTo(db.client.config.url, () => dnsFailure);
    let err: unknown;
    try {
      await strayFetches();
      err = await shipOnce(quick).catch((e: unknown) => e);
      expect(store.calls).toHaveLength(3);
    } finally { store.restore(); }
    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).errors.map(e => (e as Error).message)).toEqual(["getaddrinfo ENOTFOUND hub.example"]);
    const journal = loadState(`${opts.statePath}.generations`).files, acked = loadState(opts.statePath).files;
    const ahead = [claudeFile(), codexFile()].filter(f => journal[f].offset > acked[f].offset);
    expect(ahead).toHaveLength(1);
    // Once the store answers again only the unacknowledged lines ship.
    const before = db.rows.length;
    expect((await shipOnce(quick)).lines).toBe(2);
    expect(db.rows.length - before).toBe(2);
  });

  test("throughput cap paces the backfill", async () => {
    writeFileSync(claudeFile(), `${Array.from({ length: 40 }, (_, i) => claudeLine(i % 10)).join("\n")}\n`);
    const t0 = performance.now();
    const r = await shipOnce({ ...opts, rateBytesPerSec: 20_000, batchBytes: 2000 });
    const elapsed = (performance.now() - t0) / 1000;
    expect(r.bytes).toBeGreaterThan(5000);
    expect(elapsed).toBeGreaterThanOrEqual((r.bytes - 2000) / 20_000 - 0.05);
  });

  test("a file whose harness is decided late is reshipped so all its rows agree", async () => {
    const queueOp = JSON.stringify({ type: "queue-operation", sessionId: "s-1", timestamp: `${recentDay(3)}T08:00:00Z` });
    writeFileSync(claudeFile(), `${queueOp}\n`);
    await shipOnce(opts);
    expect(db.rows[0].harness).toBe("claude");
    appendFileSync(claudeFile(), `${claudeLine(2, "sdk-ts")}\n`);
    const r = await shipOnce(opts);
    expect(r.resets).toBe(1);
    expect(db.rows.slice(1).map((row) => [row.byte_offset, row.harness])).toEqual([
      [0, "t3"],
      [queueOp.length + 1, "t3"],
    ]);
  });

  test("a reshipped chunk with changed rows gets a new dedup token; an identical retry keeps it", async () => {
    const queueOp = JSON.stringify({ type: "queue-operation", sessionId: "s-1", timestamp: `${recentDay(3)}T08:00:00Z` });
    writeFileSync(claudeFile(), `${queueOp}\n`);
    await shipOnce({ ...opts, batchBytes: 1 });
    const first = db.tokens[0];
    appendFileSync(claudeFile(), `${claudeLine(2, "sdk-ts")}\n`);
    await shipOnce({ ...opts, batchBytes: 1 });
    // Same file, same first-chunk range [0, len), but the rows now say t3: the server must not drop it as a retry.
    expect(db.rows[1]).toMatchObject({ byte_offset: 0, harness: "t3" });
    expect(db.tokens[1]).not.toBe(first);
    rmSync(opts.statePath);
    await shipOnce({ ...opts, batchBytes: 1 });
    expect(db.tokens.slice(3, 5)).toEqual(db.tokens.slice(1, 3));
  });

  test("an equal-size in-place rewrite of a completed file is detected and reshipped", async () => {
    writeFileSync(claudeFile(), `${claudeLine(1)}\n`);
    await shipOnce(opts);
    expect(claudeLine(2).length).toBe(claudeLine(1).length);
    writeFileSync(claudeFile(), `${claudeLine(2)}\n`);
    const r = await shipOnce(opts);
    expect(r).toMatchObject({ files: 1, lines: 1, resets: 1 });
    expect(String(db.rows.at(-1)!.raw)).toContain("m2");
  });

  test("an untouched completed file is skipped without re-reading it", async () => {
    writeFileSync(claudeFile(), `${claudeLine(1)}\n`);
    await shipOnce(opts);
    const r = await shipOnce(opts);
    expect(r).toEqual({ files: 0, lines: 0, bytes: 0, resets: 0 });
  });

  test("rows carry a generation: stable across checkpoint loss, new for a different file at the same path", async () => {
    writeFileSync(claudeFile(), `${claudeLine(1)}\n`);
    await shipOnce(opts);
    const gen = db.rows[0].generation;
    expect(gen).toMatch(/^[0-9a-f]{16}$/);
    rmSync(opts.statePath);
    await shipOnce(opts);
    expect(db.rows[1].generation).toBe(gen);
    renameSync(claudeFile(), `${claudeFile()}.bak`);
    writeFileSync(claudeFile(), `${claudeLine(7)}\n`);
    await shipOnce(opts);
    expect(db.rows[2].generation).not.toBe(gen);
  });

  test("#81: raw redacts secrets, even on a torn line, while parsed columns keep the source metadata", async () => {
    const key = "sk-ant-api03-FAKEfakeFAKEfake0123456789";
    const email = "erin.fake@example.invalid";
    const authFile = JSON.stringify({ type: "claude", email, access_token: "sk-ant-oat01-FAKEfakeFAKE0123456789", refresh_token: "opaque-refresh-fake" });
    const toolResult = JSON.stringify({
      type: "user",
      sessionId: "s-1",
      cwd: "/Users/u/Gits/golems",
      entrypoint: "cli",
      timestamp: `${recentDay(3)}T08:00:01Z`,
      message: { role: "user", content: [{ type: "tool_result", content: [{ type: "text", text: `$ cat auth.json\n${authFile}\nexport ANTHROPIC_API_KEY=${key}` }] }] },
    });
    writeFileSync(claudeFile(), `${toolResult}\n{"broken": "Authorization: Bearer fakeBearer0123456789abcdef ${email}\n`);
    await shipOnce(opts);
    expect(db.rows).toHaveLength(2);
    const all = JSON.stringify(db.rows);
    for (const secret of [key, JSON.parse(authFile).access_token, "opaque-refresh-fake", "fakeBearer0123456789abcdef"]) {
      expect(all).not.toContain(secret);
    }
    // An e-mail address is not a credential; the archive keeps it.
    expect(all).toContain(email);
    expect(() => JSON.parse(String(db.rows[0].raw))).not.toThrow();
    expect(db.rows[0]).toMatchObject({ session_id: "s-1", project: "golems", type: "user" });
  });
});

test("rotation with identical first line gets a distinct generation", async () => {
  writeFileSync(claudeFile(), claudeLine(1) + "\n");
  await shipOnce(opts);
  renameSync(claudeFile(), claudeFile() + ".bak");
  writeFileSync(claudeFile(), claudeLine(1) + "\n");
  await shipOnce(opts);
  expect(db.rows[1].generation).not.toBe(db.rows[0].generation);
});

test("middle-only rewrite before the checkpoint is detected", async () => {
  const lines = Array.from({ length: 150 }, () => claudeLine(1));
  writeFileSync(claudeFile(), lines.join("\n") + "\n");
  await shipOnce(opts);
  lines[75] = claudeLine(2);
  writeFileSync(claudeFile(), lines.join("\n") + "\n");
  expect((await shipOnce(opts)).resets).toBe(1);
});

test("final checkpoint includes progress after an intermediate save", async () => {
  const first = claudeLine(1) + "\n", both = first + claudeLine(2) + "\n";
  writeFileSync(claudeFile(), both);
  const offsets: number[] = [];
  const clock = spyOn(performance, "now").mockImplementation(() => db.rows.length ? 100 : 0);
  try {
    await shipOnce({ ...opts, batchBytes: 1, saveEveryMs: 50, writeState(path, state) {
      if (path === opts.statePath) offsets.push(state.files[claudeFile()].offset);
      saveState(path, state);
    } });
  } finally { clock.mockRestore(); }
  expect(offsets).toEqual([Buffer.byteLength(first), Buffer.byteLength(both)]);
  expect((await shipOnce(opts)).lines).toBe(0);
});

test("legacy state upgrades once in place", async () => {
  mkdirSync(join(root, "state"));
  writeFileSync(opts.statePath, JSON.stringify({ version: 1, files: {} }));
  await expect(shipOnce(opts)).resolves.toBeDefined();
  expect(JSON.parse(await Bun.file(opts.statePath).text()).version).toBe(3);
});

test.each([[1, false], [1, true], [2, false], [2, true]] as const)("v%i upgrade retains old tracked files across startup, failure and the daemon cutoff; backoff=%s", async (version, fileFailureBackoff) => {
  writeFileSync(claudeFile(), `${claudeLine(1)}\n${claudeLine(2)}\n`);
  const old = new Date(`${recentDay(40)}T00:00:00Z`);
  utimesSync(claudeFile(), old, old);
  mkdirSync(join(root, "state"));
  writeFileSync(opts.statePath, JSON.stringify({ version, files: { [claudeFile()]: { offset: claudeLine(1).length + 1 } } }));
  loadState(opts.statePath); // main.ts upgrades before its first shipOnce.
  const daemon = { ...opts, fileFailureBackoff, sinceMs: Date.parse(`${recentDay(10)}T00:00:00Z`) };
  db.setFail(true);
  await expect(shipOnce(daemon)).rejects.toThrow();
  db.setFail(false);
  await afterFileBackoff(daemon, claudeFile());
  expect((await shipOnce(daemon)).lines).toBe(2);
  expect(db.rows.map((r) => JSON.parse(String(r.raw)).message.content)).toEqual(["m1", "m2"]);
  expect((await shipOnce(daemon)).lines).toBe(0);
});

test("a failed file does not block another file in the pass", async () => {
  writeFileSync(claudeFile(), claudeLine(1) + "\n");
  writeFileSync(codexFile(), codexMeta("codex_exec") + "\n");
  const insert = db.client.insert.bind(db.client);
  db.client.insert = async (table, rows, token) => {
    if (JSON.stringify(rows).includes("s-1")) throw new Error("synthetic file failure");
    return insert(table, rows, token);
  };
  await expect(shipOnce(opts)).rejects.toThrow();
  expect(db.rows).toHaveLength(1);
});

test('reset logs redact a synthetic secret in the source path', async () => {
  const secret = 'sk-ant-api03-SYNTHETICfake01234567890123456789';
  const file = join(root, 'claude', `${secret}.jsonl`);
  const logs: string[] = [];
  writeFileSync(file, `${claudeLine(1)}\n`);
  await shipOnce({ ...opts, log: m => logs.push(m) });
  writeFileSync(file, `${claudeLine(2)}\n`);
  await shipOnce({ ...opts, log: m => logs.push(m) });
  expect(logs).toHaveLength(1);
  expect(logs[0]).not.toContain(secret);
});
