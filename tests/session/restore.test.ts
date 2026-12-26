import { recentDay } from "../support/recent-day";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { clickhouseBinary, startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";
import { shipOnce } from "../../src/ship/ship";
import { restoreSession } from "../../src/session/restore";

const root = join(import.meta.dir, "../..");
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
describe.skipIf(!clickhouseBinary())("session restore → real ClickHouse and CLI", () => {
  let ch: LocalClickHouse, dir: string, source: string, bytes: Buffer;
  const receiptFrom = (stdout: string) => JSON.parse(readFileSync(join(dirname(/^file=(.+)$/m.exec(stdout)![1]), "receipt.json"), "utf8"));
  const cli = async (...args: string[]) => {
    const proc = Bun.spawn([join(root, "bin/tokenlayer"), "session", "restore", ...args], {
      cwd: root, env: { PATH: process.env.PATH, TOKENLAYER_ENV_FILES: "/dev/null", CLICKHOUSE_URL: ch.client.config.url },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, code };
  };
  beforeAll(async () => {
    ch = await startLocalClickHouse();
    await applySchema(ch.client);
    dir = mkdtempSync(join(tmpdir(), "tokenlayer-restore-"));
    source = join(dir, "source.jsonl");
    const now = new Date();
    const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    bytes = Buffer.concat([
      Buffer.from('{"type":"queue-operation"}\n'),
      Buffer.from(` { "type":"session_meta", "timestamp":"${now.toISOString()}", "payload":{"id":"native-id", "session_id":"alias-id"} }\r\n`),
      Buffer.from(`{"type":"turn_context","timestamp":"${nextMonth.toISOString()}","payload":{"model":"שלום"}}\n`),
      Buffer.from([0xff, 0xfe, 0, 34, 92, 10]),
    ]);
    writeFileSync(source, bytes);
    const opts = { machine: "m1", roots: [{ kind: "codex" as const, dir }], statePath: join(dir, "checkpoint"), clickhouse: ch.client, rateBytesPerSec: 0 };
    await shipOnce(opts);
    // Replay with different batches: duplicate physical rows must collapse across partitions.
    rmSync(opts.statePath);
    await shipOnce({ ...opts, batchBytes: 1 });
  }, 40_000);
  afterAll(async () => { await ch?.stop(); if (dir) rmSync(dir, { recursive: true, force: true }); });

  test("reconstructs original bytes, including rows without ids, via native id or alias", async () => {
    for (const id of ["native-id", "alias-id"]) {
      const result = await cli(id, "--to", join(dir, "out"));
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const receipt = receiptFrom(result.stdout);
      expect(readFileSync(receipt.file).equals(bytes)).toBe(true);
      expect(receipt).toMatchObject({ bytes: bytes.length, rows: 4, sha256: hash(bytes), scope: "archived-contiguous-prefix", sourceComplete: "unknown" });
      expect(statSync(receipt.file).mode & 0o777).toBe(0o600);
      expect(statSync(receipt.directory).mode & 0o777).toBe(0o700);
    }
  });

  test("a 12 MiB line survives hex decoding and slice reassembly", async () => {
    const id = "large-line";
    const raw = "a".repeat(12 * 1024 * 1024 - 1) + "\n";
    const line = fixture(id, 0, raw);
    await ch.client.insert("session_events", [line]);
    const queries: string[] = [];
    const client = Object.create(ch.client);
    client.queryJSON = (sql: string) => {
      if (sql.includes("session_events FINAL")) queries.push(sql);
      return ch.client.queryJSON(sql);
    };
    const receipt = await restoreSession(client, id, { to: join(dir, "large-out") });
    expect(receipt).toMatchObject({ bytes: raw.length, sha256: line.content_hash, byteExact: true });
    expect(queries[0]).toContain("SELECT DISTINCT");
    expect(queries[0]).not.toContain("max_memory_usage");
    expect(queries.length).toBeGreaterThanOrEqual(5);
    for (const sql of queries.slice(1)) expect(sql).toContain("max_memory_usage=536870912");
  });

  test("shipOnce redactions keep source offsets and report the actual output hash", async () => {
    const first = '{"sessionId":"masked","password":"invented-long-value"}\n';
    const tail = '{"sessionId":"masked","text":"[redacted]"}\n';
    const expected = Buffer.from(first.replace("invented-long-value", "[redacted]") + tail);
    const input = mkdtempSync(join(dir, "masked-"));
    writeFileSync(join(input, "sample.jsonl"), first + tail);
    await shipOnce({ machine: "test", roots: [{ kind: "claude", dir: input }], statePath: join(dir, "masked-state"), clickhouse: ch.client, rateBytesPerSec: 0 });
    const result = await cli("masked", "--to", join(dir, "masked-out"));
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("1 redacted line");
    expect(result.stdout).toContain("not byte-exact");
    const receipt = receiptFrom(result.stdout);
    expect(receipt).toMatchObject({ redactedLines: 1, byteExact: false, bytes: expected.length, sha256: hash(expected) });
    expect(readFileSync(receipt.file)).toEqual(expected);
  });

  const fixture = (id: string, index: number, raw = "{}\n") => ({
    machine: "pages", path: "/" + id, generation: "g", session_id: id, byte_offset: index * 3,
    raw, line_bytes: Buffer.byteLength(raw), content_hash: hash(Buffer.from(raw)), ts: `${recentDay(3)} 00:00:00.000`,
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) test(`interrupt ${signal} removes only this partial restore`, async () => {
    const to = mkdtempSync(join(dir, "interrupt-"));
    writeFileSync(join(to, "existing"), "keep");
    const proc = Bun.spawn([process.execPath, "-e", `
      import { ClickHouse } from "./src/lib/clickhouse";
      import { restoreSession } from "./src/session/restore";
      const client = ClickHouse.fromEnv(), query = client.queryJSON.bind(client);
      let pages = 0;
      client.queryJSON = async sql => {
        if (sql.includes("AS raw_hex") && ++pages === 2) {
          console.log("paused");
          await Bun.sleep(10000);
        }
        return query(sql);
      };
      await restoreSession(client, "native-id", { to: process.env.OUT, pageRows: 1 });
    `], { cwd: root, env: { PATH: process.env.PATH, CLICKHOUSE_URL: ch.client.config.url, OUT: to }, stdout: "pipe" });
    try {
      const ready = await proc.stdout.getReader().read();
      expect(new TextDecoder().decode(ready.value)).toContain("paused");
      const bundle = readdirSync(to).find(name => name.startsWith("restore-"))!;
      const files = readdirSync(join(to, bundle));
      proc.kill(signal);
      const code = await proc.exited;
      expect(files).toEqual(["session.jsonl.partial"]);
      expect(code).toBe(signal === "SIGINT" ? 130 : 143);
      expect(readdirSync(to)).toEqual(["existing"]);
    } finally {
      if (proc.exitCode === null && !proc.signalCode) proc.kill();
      await proc.exited;
    }
  });

  test("late conflict at the pinned last offset fails before publication", async () => {
    const id = "late", to = join(dir, id);
    await ch.client.insert("session_events", [fixture(id, 0)]);
    const client = Object.create(ch.client);
    client.queryJSON = async (sql: string) => {
      const result = await ch.client.queryJSON(sql);
      if (sql.includes("AS raw_hex")) await ch.client.insert("session_events", [fixture(id, 0, "[]\n")]);
      return result;
    };
    await expect(restoreSession(client, id, { to })).rejects.toThrow(/archive changed/);
    expect(readdirSync(dir)).not.toContain(id);
  });

  test("cursor returns the other hash at a page boundary", async () => {
    const id = "two-hashes";
    await ch.client.insert("session_events", [fixture(id, 0), fixture(id, 0, "[]\n"), fixture(id, 1)]);
    const client = Object.create(ch.client);
    const offsets: string[] = [];
    client.queryJSON = async (sql: string) => {
      const result = await ch.client.queryJSON(sql);
      if (sql.includes("AS raw_hex")) offsets.push(String(result[0]?.offset));
      return result;
    };
    await expect(restoreSession(client, id, { to: dir, pageRows: 1 })).rejects.toThrow(/conflicting offset/);
    expect(offsets).toEqual(["0", "0"]);
  });

  test("readback detects a changed byte written between pages", async () => {
    const to = join(dir, "readback"), client = Object.create(ch.client);
    let pages = 0;
    client.queryJSON = async (sql: string) => {
      if (sql.includes("AS raw_hex") && ++pages === 2) {
        const bundle = join(to, readdirSync(to)[0]);
        writeFileSync(join(bundle, readdirSync(bundle)[0]), "X", { flag: "r+" });
      }
      return ch.client.queryJSON(sql);
    };
    await expect(restoreSession(client, "native-id", { to, pageRows: 1 })).rejects.toThrow(/readback mismatch/);
    expect(readdirSync(dir)).not.toContain("readback");
  });

  test("torn redacted line reports its source offset", async () => {
    const id = "torn";
    await ch.client.insert("session_events", [fixture(id, 0), { ...fixture(id, 1), raw: "broken [redacted]\n" }]);
    const result = await cli(id, "--to", join(dir, id));
    expect(result.stderr).toContain("offset 3: redacted line is not JSON; exactness cannot be shown");
    expect(result.stderr).not.toContain("broken");
  });

  test("a growing file stops at the pinned offset", async () => {
    const id = "append";
    await ch.client.insert("session_events", [0, 1, 2].map(i => fixture(id, i)));
    const client = Object.create(ch.client);
    let pages = 0;
    client.queryJSON = async (sql: string) => {
      const result = await ch.client.queryJSON(sql);
      if (sql.includes("AS raw_hex") && ++pages === 1) await ch.client.insert("session_events", [fixture(id, 3)]);
      return result;
    };
    const receipt = await restoreSession(client, id, { to: dir, pageRows: 2 });
    expect(pages).toBe(2);
    expect(receipt).toMatchObject({ rows: 3, redactedLines: 0, byteExact: true });
    expect(readFileSync(receipt.file, "utf8")).toBe("{}\n".repeat(3));
  });

  test("corruption inside and across pages leaves no output", async () => {
    for (const index of [1, 2]) {
      for (const defect of ["gap", "overlap", "changed", "conflict", "invalid-json", "secret", "lf"]) {
        const id = defect + index, to = join(dir, id);
        const rows = [0, 1, 2, 3].map(i => fixture(id, i));
        const row = rows[index];
        if (defect === "gap") row.byte_offset++;
        if (defect === "overlap") row.byte_offset--;
        if (defect === "changed") row.raw = "[]\n";
        if (defect === "conflict") rows.push(fixture(id, index - 1, "[]\n"));
        if (defect === "invalid-json") row.raw = "broken [redacted]\n";
        if (defect === "secret") row.raw = '{"password":"invented","note":"[redacted]"}\n';
        if (defect === "lf") row.raw = '"[redacted]"\n\n';
        await ch.client.insert("session_events", rows);
        await expect(restoreSession(ch.client, id, { to, pageRows: 2 })).rejects.toThrow(/archive/);
        expect(readdirSync(dir)).not.toContain(id);
      }
    }
  });

  test("rejects cross-Mac/path/generation ambiguity; selectors isolate one identity", async () => {
    const [row] = await ch.client.queryJSON<Record<string, unknown>>("SELECT * EXCEPT ingested_at FROM tokenlayer.session_events FINAL WHERE session_id='native-id'");
    for (const change of [{ machine: "m4" }, { path: "/other/source.jsonl" }, { generation: "another-generation" }]) {
      await ch.client.insert("session_events", [{ ...row, ...change }]);
    }
    expect((await cli("native-id", "--to", join(dir, "ambiguous"))).code).toBe(1);
    const result = await cli("native-id", "--machine", "m1", "--path", source, "--generation", String(row.generation), "--to", join(dir, "selected"));
    expect(result.code).toBe(0);
    expect(readFileSync(receiptFrom(result.stdout).file).equals(bytes)).toBe(true);
  });

  test("rejects corrupt, legacy, gapped, overlapping and conflicting archives before publishing", async () => {
    const raw = Buffer.from('{"type":"user"}\n');
    const base = { machine: "bad", path: "/bad.jsonl", generation: "g", byte_offset: 0, line_bytes: raw.length, raw: raw.toString(), content_hash: hash(raw), ts: `${recentDay(3)} 00:00:00.000` };
    const variants = [
      [{ content_hash: "legacy:" + hash(raw) }], [{ line_bytes: raw.length + 1 }], [{ content_hash: "0".repeat(64) }],
      [{ byte_offset: 1 }], [{}, { byte_offset: raw.length + 1 }], [{}, { byte_offset: 1 }],
      [{}, { raw: "{}\n", line_bytes: 3, content_hash: hash(Buffer.from("{}\n")) }],
    ];
    for (let i = 0; i < variants.length; i++) {
      const id = `bad-${i}`, to = join(dir, id);
      await ch.client.insert("session_events", variants[i].map(v => ({ ...base, ...v, session_id: id, path: `/${id}.jsonl` })));
      const result = await cli(id, "--to", to);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(await Bun.file(join(to, "session.jsonl")).exists()).toBe(false);
      expect(readdirSync(dir).includes(id)).toBe(false);
      expect(result.stderr).toMatch(/archive (has a gap|lacks a source-byte hash|byte length or hash mismatch)/);
    }
  });

  test.each([
    ["two-lines", "{}\n{}\n"],
    ["missing-lf", "{}"],
  ])("rejects a correctly hashed row with bad framing (%s) before publishing", async (id, raw) => {
    const data = Buffer.from(raw);
    await ch.client.insert("session_events", [{
      machine: "test", path: `/${id}.jsonl`, generation: "g", byte_offset: 0, session_id: id,
      raw, line_bytes: data.length, content_hash: hash(data), ts: `${recentDay(3)} 00:00:00.000`,
    }]);
    const result = await cli(id, "--to", join(dir, id));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("archive row is not one complete LF-terminated line");
    expect(result.stdout).toBe("");
    expect(readdirSync(dir)).not.toContain(id);
  });

  test("receipt.json stays private under umask 022", async () => {
    const raw = "{}\n";
    await ch.client.insert("session_events", [{
      machine: "test", path: "/private.jsonl", generation: "g", byte_offset: 0, session_id: "private",
      raw, line_bytes: Buffer.byteLength(raw), content_hash: hash(Buffer.from(raw)), ts: `${recentDay(3)} 00:00:00.000`,
    }]);
    // Set the mask in the child only. A restrictive inherited mask could hide a public receipt.
    const proc = Bun.spawn(["/bin/sh", "-c", 'umask 022 && exec "$@"', "restore",
      join(root, "bin/tokenlayer"), "session", "restore", "private", "--to", join(dir, "private")], {
      cwd: root, env: { PATH: process.env.PATH, TOKENLAYER_ENV_FILES: "/dev/null", CLICKHOUSE_URL: ch.client.config.url },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, stderr).toBe(0);
    const receipt = receiptFrom(stdout);
    expect(statSync(join(receipt.directory, "receipt.json")).mode & 0o777).toBe(0o600);
  });

  test("source blank lines are rejected as gaps; an unshipped tail is never claimed complete", async () => {
    const gap = join(dir, "gap.jsonl"), tail = join(dir, "tail.jsonl");
    const line = (id: string) => `{"sessionId":"${id}"}\n`;
    writeFileSync(gap, line("gap") + "\n" + line("gap"));
    writeFileSync(tail, line("tail") + '{"partial":');
    await shipOnce({ machine: "edge", roots: [{ kind: "claude", dir }], statePath: join(dir, "edges-state"), clickhouse: ch.client, rateBytesPerSec: 0 });
    expect((await cli("gap", "--to", join(dir, "gap-out"))).code).toBe(1);
    const result = await cli("tail", "--to", join(dir, "tail-out"));
    expect(result.code).toBe(0);
    const receipt = receiptFrom(result.stdout);
    expect(readFileSync(receipt.file)).toEqual(Buffer.from(line("tail")));
    expect(receipt.sourceComplete).toBe("unknown");
  });

  test("missing sessions, SQL-shaped ids and invalid flags fail without creating output", async () => {
    for (const args of [["missing"], ["' OR 1=1 --"], ["native-id", "--typo"], ["native-id", "--to"]]) {
      const result = await cli(...args);
      expect(result.code).not.toBe(0);
      expect(result.stdout).toBe("");
    }
  });

  test("protects repo output, symlink aliases, and existing restores", async () => {
    const repo = join(dir, "output-repo");
    const { mkdirSync, symlinkSync } = await import("node:fs");
    mkdirSync(repo);
    expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
    const run = (to: string) => cli("tail", "--to", to);
    const denied = await run(join(repo, "unignored"));
    expect(denied.code).toBe(1);
    expect(denied.stderr).toContain("gitignored");
    expect(readdirSync(repo)).toEqual([".git"]);
    writeFileSync(join(repo, ".gitignore"), "ignored/\n");
    const first = await run(join(repo, "ignored"));
    expect(first.code).toBe(0);
    const receipt = receiptFrom(first.stdout);
    const second = await run(join(repo, "ignored"));
    expect(second.code).toBe(0);
    expect(receiptFrom(second.stdout).file).not.toBe(receipt.file);
    expect(hash(readFileSync(receipt.file))).toBe(receipt.sha256);
    const alias = join(dir, "repo-alias");
    symlinkSync(repo, alias);
    expect((await run(join(alias, "unignored"))).code).toBe(1);
    // A broken Git configuration must not be mistaken for a non-repo destination.
    const existing = readdirSync(join(repo, "ignored"));
    writeFileSync(join(repo, ".git/config"), "[broken\n");
    const invalid = await run(join(repo, "ignored"));
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain("cannot verify");
    expect(readdirSync(join(repo, "ignored"))).toEqual(existing);
  });

  test("does not echo payloads or server diagnostics on query failure", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("private-archive-payload", { status: 500 }) });
    try {
      const proc = Bun.spawn([process.execPath, "src/session/main.ts", "session", "restore", "x"], {
        cwd: root, env: { PATH: process.env.PATH, TOKENLAYER_ENV_FILES: "/dev/null", CLICKHOUSE_URL: server.url.href }, stdout: "pipe", stderr: "pipe",
      });
      expect(await proc.exited).toBe(1);
      expect(await new Response(proc.stdout).text()).toBe("");
      expect(await new Response(proc.stderr).text()).not.toContain("private-archive-payload");
    } finally { server.stop(true); }
  });
});
