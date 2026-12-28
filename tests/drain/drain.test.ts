import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fixture from "../fixtures/usage-queue.json";
import { drainOnce } from "../../src/drain/drain";
import { Spool } from "../../src/drain/spool";
import { ClickHouse } from "../../src/lib/clickhouse";

type Insert = { query: string; token: string | null; rows: unknown[]; user: string | null };

function fakeClickHouse(failFirst: number) {
  const inserts: Insert[] = [];
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      calls++;
      const url = new URL(req.url);
      const body = await req.text();
      if (calls <= failFirst) return new Response("Code: 210. Connection refused", { status: 503 });
      inserts.push({
        query: url.searchParams.get("query") ?? "",
        token: url.searchParams.get("insert_deduplication_token"),
        rows: body.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)),
        user: req.headers.get("x-clickhouse-user"),
      });
      return new Response("");
    },
  });
  return { server, inserts, calls: () => calls };
}

function fakeHub(pages: unknown[][]) {
  const seen: { count: string | null; auth: string | null; path: string }[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      seen.push({ count: url.searchParams.get("count"), auth: req.headers.get("authorization"), path: url.pathname });
      return Response.json(pages.shift() ?? []);
    },
  });
  return { server, seen };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tokenlayer-drain-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ch = (port: number | undefined) =>
  new ClickHouse({ url: `http://127.0.0.1:${port}`, user: "tl", password: "pw", database: "tokenlayer" });

// Build the wire text directly so the fake hub never has to stringify it.
function deepItem(): string {
  // The first overflow at collection (32K levels on Bun) can fit once walk warms up.
  // Leave stack headroom for that variation while keeping the wire item near 128 KiB.
  const depth = 1 << 16;
  return "[".repeat(depth) + '"private evidence"' + "]".repeat(depth);
}

describe("drainOnce", () => {
  test.each([0, 0o400])("no pop until spool access recovers (mode %i)", async mode => {
    const spool = new Spool(dir);
    writeFileSync(spool.file, "", { mode });
    const hub = fakeHub([[fixture[0]]]);
    const db = fakeClickHouse(0);
    const options = { hubUrl: String(hub.server.url), mgmtKey: "k", hub: "test", clickhouse: ch(db.server.port), spool };
    try {
      await expect(drainOnce(options)).rejects.toThrow();
      expect(hub.seen).toHaveLength(0);
      chmodSync(spool.file, 0o600);
      expect((await drainOnce(options)).inserted).toBe(1);
      expect(hub.seen).toHaveLength(1);
    } finally {
      hub.server.stop(true);
      db.server.stop(true);
    }
  });

  test.each([false, true])("counts durable rows and replays in order after cutoff (insert failure: %s)", async fail => {
    const loads: number[] = [];
    const spool = new class extends Spool {
      override batches() {
        const batches = super.batches();
        loads.push(batches.length);
        return batches;
      }
    }(dir);
    const tokens = [[1], [2, 3], [4, 5, 6]].map(rows => spool.append(rows));
    const hub = fakeHub([[fixture[0], fixture[1]]]);
    const clickhouse = ch(1);
    const sent: string[] = [];
    let now = 0;
    clickhouse.insert = async (_, _rows, token) => {
      sent.push(token!);
      if (sent.length === 1 || !fail) now += 15_000;
      if (fail && sent.length === 3) throw Error("offline");
    };
    const options = { spool, clickhouse, hubUrl: String(hub.server.url), hub: "test", mgmtKey: "k", nowMs: () => now };
    try {
      const result = await drainOnce({ ...options, onInsertError: () => spool.append([7, 8]) });
      const pending = new Spool(dir).batches();
      expect(result).toEqual({ drained: 2, inserted: 3, rejected: 0, spooled: fail ? 7 : 5 });
      expect(sent).toEqual(tokens.slice(0, fail ? 3 : 2));
      expect(pending[0]).toEqual({ token: tokens[2], rows: [4, 5, 6] });
      expect(pending.map(b => b.rows.length)).toEqual(fail ? [3, 2, 2] : [3, 2]);
      const firstLoads = loads.splice(0);
      clickhouse.insert = async (_, _rows, token) => { sent.push(token!); };
      expect(await drainOnce(options)).toEqual({ drained: 0, inserted: result.spooled, spooled: 0, rejected: 0 });
      expect(sent.slice(fail ? 3 : 2)).toEqual(pending.map(b => b.token));
      expect(new Spool(dir).batches()).toEqual([]);
      expect({ firstLoads, retry: loads }).toEqual({ firstLoads: fail ? [3, 3, 3] : [3, 3], retry: [pending.length, 0] });
    } finally { hub.server.stop(true); }
  });

  const deep = deepItem();
  for (const [position, index, count] of [["last", 1, 1], ["first", 0, 1], ["middle", 1, 2]] as const) {
    test(`keeps good rows when a deeply nested reject comes ${position}`, async () => {
      const page = fixture.slice(0, count).map(row => JSON.stringify(row));
      page.splice(index, 0, deep);
      const hub = Bun.serve({ port: 0, fetch: () => new Response("[" + page.join(",") + "]") });
      const db = fakeClickHouse(0);
      const spool = new Spool(dir);
      try {
        const result = await drainOnce({ hubUrl: String(hub.url), mgmtKey: "k", hub: "test", clickhouse: ch(db.server.port), spool })
          .catch(error => error.name);
        expect({ result, sent: db.inserts.flatMap(i => i.rows).length, disk: existsSync(spool.file), reject: existsSync(spool.rejectsFile) })
          .toEqual({ result: { drained: count + 1, inserted: count, spooled: 0, rejected: 1 }, sent: count, disk: true, reject: true });
        expect(JSON.parse(readFileSync(spool.rejectsFile, "utf8"))).toEqual({
          at: expect.any(String), reason: "could not prepare usage reject", index,
        });
      } finally {
        hub.stop(true);
        db.server.stop(true);
      }
    });
  }

  test("pops the queue with a bearer key and inserts mapped rows", async () => {
    const hub = fakeHub([fixture]);
    const db = fakeClickHouse(0);
    const result = await drainOnce({
      hubUrl: `http://127.0.0.1:${hub.server.port}`,
      mgmtKey: "k",
      hub: "m1",
      clickhouse: ch(db.server.port),
      spool: new Spool(dir),
      pageSize: 500,
    });
    hub.server.stop(true);
    db.server.stop(true);

    expect(result).toEqual({ drained: 2, inserted: 2, spooled: 0, rejected: 0 });
    expect(hub.seen[0]).toEqual({ count: "500", auth: "Bearer k", path: "/v8/management/observability/usage/queue" });
    expect(db.inserts).toHaveLength(1);
    expect(db.inserts[0].query).toBe("INSERT INTO tokenlayer.proxy_usage FORMAT JSONEachRow");
    expect(db.inserts[0].token).toMatch(/^[0-9a-f]{64}$/);
    expect(db.inserts[0].user).toBe("tl");
    expect(db.inserts[0].rows).toHaveLength(2);
    expect(new Spool(dir).pending()).toBe(0);
  });

  test("keeps paging while a page comes back full", async () => {
    const hub = fakeHub([[fixture[0], fixture[1]], [fixture[0]]]);
    const db = fakeClickHouse(0);
    const result = await drainOnce({
      hubUrl: `http://127.0.0.1:${hub.server.port}`,
      mgmtKey: "k",
      hub: "m1",
      clickhouse: ch(db.server.port),
      spool: new Spool(dir),
      pageSize: 2,
    });
    hub.server.stop(true);
    db.server.stop(true);
    expect(hub.seen).toHaveLength(2);
    expect(result.drained).toBe(3);
  });

  test("spools drained records when ClickHouse is down, then retries with the same token", async () => {
    const db = fakeClickHouse(1);
    const hub1 = fakeHub([fixture]);
    const first = await drainOnce({
      hubUrl: `http://127.0.0.1:${hub1.server.port}`,
      mgmtKey: "k",
      hub: "m1",
      clickhouse: ch(db.server.port),
      spool: new Spool(dir),
      pageSize: 500,
    });
    hub1.server.stop(true);
    expect(first).toEqual({ drained: 2, inserted: 0, spooled: 2, rejected: 0 });
    expect(new Spool(dir).pending()).toBe(1);

    // A fresh process (new Spool instance) finds the batch on disk and flushes it.
    const hub2 = fakeHub([]);
    const second = await drainOnce({
      hubUrl: `http://127.0.0.1:${hub2.server.port}`,
      mgmtKey: "k",
      hub: "m1",
      clickhouse: ch(db.server.port),
      spool: new Spool(dir),
      pageSize: 500,
    });
    hub2.server.stop(true);
    db.server.stop(true);
    expect(second).toEqual({ drained: 0, inserted: 2, spooled: 0, rejected: 0 });
    expect(db.inserts).toHaveLength(1);
    expect(db.inserts[0].rows).toHaveLength(2);
    expect(new Spool(dir).pending()).toBe(0);
  });

  test("records the drain even if the hub is unreachable after the spool flush", async () => {
    const db = fakeClickHouse(0);
    const result = await drainOnce({
      hubUrl: "http://127.0.0.1:1",
      mgmtKey: "k",
      hub: "m1",
      clickhouse: ch(db.server.port),
      spool: new Spool(dir),
      pageSize: 500,
    }).catch((e: Error) => e);
    db.server.stop(true);
    expect(result).toBeInstanceOf(Error);
  });

  test("never drops unmappable records: they go to the rejects file", async () => {
    const hub = fakeHub([["not-an-object", fixture[0]]]);
    const db = fakeClickHouse(0);
    const result = await drainOnce({
      hubUrl: `http://127.0.0.1:${hub.server.port}`,
      mgmtKey: "k",
      hub: "m1",
      clickhouse: ch(db.server.port),
      spool: new Spool(dir),
      pageSize: 500,
    });
    hub.server.stop(true);
    db.server.stop(true);
    expect(result).toEqual({ drained: 2, inserted: 1, spooled: 0, rejected: 1 });
    const rejects = join(dir, "rejects.ndjson");
    expect(existsSync(rejects)).toBe(true);
    expect(JSON.parse(readFileSync(rejects, "utf8"))).toEqual({
      at: expect.any(String), reason: "usage record is not a JSON object", item: "not-an-object",
    });
  });
});

describe("drainOnce secret hygiene", () => {
  const KEY = "sk-ant-api03-FAKEfakeFAKEfake0123456789";
  const EMAIL = "dave.fake@example.invalid";

  test("rejected string records and nested failure text never reach disk unredacted", async () => {
    const hub = fakeHub([
      [
        `{"source":"${EMAIL}","api_key":"${KEY}"`, // invalid queued JSON, emitted by CPA as a string
        [KEY, { nested: EMAIL }],
        { timestamp: "garbage", fail: { body: `bad key ${KEY} for ${EMAIL}` }, deep: { auth: { access_token: "opaque-secret-value" } } },
      ],
    ]);
    const db = fakeClickHouse(0);
    const result = await drainOnce({
      hubUrl: `http://127.0.0.1:${hub.server.port}`,
      mgmtKey: "k",
      hub: "m1",
      clickhouse: ch(db.server.port),
      spool: new Spool(dir),
      pageSize: 500,
    });
    hub.server.stop(true);
    db.server.stop(true);
    expect(result.rejected).toBe(3);
    const rejects = readFileSync(join(dir, "rejects.ndjson"), "utf8");
    expect(rejects.trim().split("\n")).toHaveLength(3);
    for (const secret of [KEY, EMAIL, "opaque-secret-value"]) expect(rejects).not.toContain(secret);
  });

  test("an HTTP-200 insert exception keeps the batch in the spool", async () => {
    const hub = fakeHub([fixture]);
    const db = Bun.serve({
      port: 0,
      async fetch(req) {
        await req.text();
        return new Response("Code: 209. DB::Exception: Timeout exceeded while writing to socket. (SOCKET_TIMEOUT)", {
          headers: { "X-ClickHouse-Exception-Code": "209" },
        });
      },
    });
    const errors: unknown[] = [];
    const result = await drainOnce({
      hubUrl: `http://127.0.0.1:${hub.server.port}`,
      mgmtKey: "k",
      hub: "m1",
      clickhouse: ch(db.port),
      spool: new Spool(dir),
      pageSize: 500,
      onInsertError: (e) => errors.push(e),
    });
    hub.server.stop(true);
    db.stop(true);
    expect(result).toEqual({ drained: 2, inserted: 0, spooled: 2, rejected: 0 });
    expect(new Spool(dir).pending()).toBe(1);
    expect(errors).toHaveLength(1);
  });
});

describe("Spool", () => {
  test("keeps only the page index and fixed reason when reject serialization fails", () => {
    const spool = new Spool(dir);
    // BigInt passes both redactions and forces JSON.stringify to throw.
    spool.reject({ reason: "private evidence", item: 1n }, { index: 4, extraKeys: [] });
    expect(JSON.parse(readFileSync(spool.rejectsFile, "utf8"))).toEqual({
      at: expect.any(String), reason: "could not prepare usage reject", index: 4,
    });
  });

  test("flush stops at the first failing batch and keeps it and everything after", async () => {
    const spool = new Spool(dir);
    spool.append([{ a: 1 }]);
    spool.append([{ a: 2 }]);
    spool.append([{ a: 3 }]);
    const sent: number[] = [];
    let n = 0;
    const flush = spool.flush(async (rows) => {
      n++;
      if (n === 2) throw new Error("boom");
      sent.push((rows[0] as { a: number }).a);
    });
    await expect(flush).rejects.toThrow("boom");
    expect(sent).toEqual([1]);
    const again = new Spool(dir);
    expect(again.pending()).toBe(2);
    const tokens = again.batches().map((b) => b.token);
    expect(new Set(tokens).size).toBe(2);
  });

  test("a batch keeps its dedup token across processes", () => {
    const spool = new Spool(dir);
    const token = spool.append([{ a: 1 }]);
    expect(new Spool(dir).batches()[0].token).toBe(token);
  });

  test("survives a torn last line from a crash mid-append", async () => {
    const spool = new Spool(dir);
    spool.append([{ a: 1 }]);
    const { appendFileSync } = await import("node:fs");
    appendFileSync(join(dir, "spool.ndjson"), '{"token":"abc","rows":[{"a"');
    expect(new Spool(dir).pending()).toBe(1);
  });
});

test("malformed popped page is durably rejected with secrets redacted", async () => {
  const hub = Bun.serve({ port: 0, fetch: () => new Response('{"access_token":"synthetic-secret",broken') });
  const spool = new Spool(dir);
  try {
    await expect(drainOnce({ hubUrl: `http://127.0.0.1:${hub.port}`, mgmtKey: "fake", hub: "test", spool, clickhouse: ch(1) })).rejects.toThrow();
    const rejected = readFileSync(spool.rejectsFile, "utf8");
    expect(rejected).toContain("malformed");
    expect(rejected).not.toContain("synthetic-secret");
  } finally { hub.stop(true); }
});

test.each(["truncated", "non-array", "encoded-string", "nested-string"])("%s page receipts enforce the ordinary reject denylist", async (form) => {
  const item = { timestamp: "invalid", access_token_sha256: "synthetic-digest", client_ip: "192.0.2.123", response_headers: { "X-ClickHouse-Key": "synthetic-password" } };
  const ordinary = fakeHub([[item]]);
  const spool = new Spool(dir);
  try {
    await drainOnce({ hubUrl: `http://127.0.0.1:${ordinary.server.port}`, mgmtKey: "fake", hub: "test", spool, clickhouse: ch(1) });
  } finally { ordinary.server.stop(true); }
  const body = form === "truncated" ? JSON.stringify([item]).slice(0, -1)
    : form === "encoded-string" ? JSON.stringify(JSON.stringify(item))
    : form === "nested-string" ? JSON.stringify({ payload: JSON.stringify(item) }) : JSON.stringify(item);
  const hub = Bun.serve({ port: 0, fetch: () => new Response(body) });
  try {
    await expect(drainOnce({ hubUrl: `http://127.0.0.1:${hub.port}`, mgmtKey: "fake", hub: "test", spool, clickhouse: ch(1) })).rejects.toThrow();
    const receipts = readFileSync(spool.rejectsFile, "utf8");
    expect(receipts.trim().split("\n")).toHaveLength(2);
    for (const sentinel of [item.access_token_sha256, item.client_ip, item.response_headers["X-ClickHouse-Key"]]) expect(receipts.includes(sentinel)).toBe(false);
  } finally { hub.stop(true); }
});
