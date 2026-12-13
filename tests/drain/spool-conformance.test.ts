import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drainOnce } from "../../src/drain/drain";
import { Spool } from "../../src/drain/spool";
import { ClickHouse } from "../../src/lib/clickhouse";

// Exit without unwinding Spool.flush's finally. Both endpoints are loopback fixtures.
const worker = `
  import { drainOnce } from "./src/drain/drain";
  import { Spool } from "./src/drain/spool";
  import { ClickHouse } from "./src/lib/clickhouse";
  const [, dir, url, cut] = Bun.argv;
  class Disk extends Spool {
    append(rows) {
      if (cut === "pop") process.exit(42);
      return super.append(rows);
    }
  }
  class Client extends ClickHouse {
    async insert(...args) {
      if (cut === "ack" && this.confirmed) process.exit(42);
      await super.insert(...args);
      this.confirmed = true;
      if (cut === "commit") process.exit(42);
    }
  }
  await drainOnce({ hubUrl: url, hub: "test", mgmtKey: "test", pageSize: 1, maxPages: 2,
    spool: new Disk(dir), clickhouse: new Client({ url, database: "tokenlayer", user: "test", password: "" }) });
`;

async function exercise(cut: string) {
  const dir = mkdtempSync(join(tmpdir(), "spool-cut-"));
  const queue = [1, 2].map(id => ({ timestamp: new Date(0).toISOString(), execution_id: String(id) }));
  const calls: string[] = [];
  const requests: {
    token: string;
    body: string;
    query: string | null;
    wait: string | null;
    disk: ReturnType<Spool["batches"]>;
  }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET") {
        calls.push(url.pathname);
        return Response.json(queue.splice(0, 1));
      }
      const body = await req.text();
      calls.push(JSON.parse(body).execution_id);
      requests.push({ token: url.searchParams.get("insert_deduplication_token") ?? "", body,
        query: url.searchParams.get("query"), wait: url.searchParams.get("wait_end_of_query"),
        disk: new Spool(dir).batches() });
      if (cut === "error" && requests.length === 2) return new Response("DB::Exception: ambiguous");
      return new Response("");
    },
  });
  try {
    const url = String(server.url).replace(/\/$/, "");
    const child = Bun.spawn([process.execPath, "-e", worker, dir, url, cut], {
      cwd: join(import.meta.dir, "../.."), timeout: 3000, env: {},
    });
    expect(await child.exited).toBe(cut === "error" ? 0 : 42);
    const spool = new Spool(dir);
    const snapshot = [2 - queue.length, spool.pending(), requests.length];
    const result = await drainOnce({ hubUrl: url, mgmtKey: "test", hub: "test", spool,
      clickhouse: new ClickHouse({ url, database: "tokenlayer", user: "test", password: "" }), pageSize: 1 });
    expect(result.spooled).toBe(0);
    return { snapshot, calls, requests };
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

const model = () => readFileSync(new URL("../../formal/drain-spool/DrainSpool.tla", import.meta.url), "utf8");
const get = "/v8/management/observability/usage/queue";
const traces = {
  pop: [get, get, get, "2"], // Counterexample: the first page never returns.
  commit: [get, get, "1", "1", "2", get],
  ack: [get, get, "1", "1", "2", get],
  error: [get, get, "1", "2", "2", get],
};

for (const [cut, trace] of Object.entries(traces)) {
  test(`drain spool restart at ${cut} matches the model witness`, async () => {
    const { calls, requests, snapshot } = await exercise(cut);
    expect(calls).toEqual(trace);
    expect(requests[0].disk).toHaveLength(cut === "pop" ? 1 : 2);
    const row = model().match(new RegExp(`<<"${cut}", (\\d+), (\\d+), (\\d+)>>`));
    expect(row?.slice(1).map(Number)).toEqual(snapshot);
    const first = new Map<string, { body: string; token: string }>();
    for (const { body, token, disk, query, wait } of requests) {
      expect(query).toBe("INSERT INTO tokenlayer.proxy_usage FORMAT JSONEachRow");
      expect(wait).toBe("1");
      const item = JSON.parse(body);
      expect(token).toMatch(/^[a-f0-9]{64}$/);
      expect(disk).toContainEqual({ token, rows: [item] });
      if (first.has(item.execution_id)) expect(first.get(item.execution_id)).toEqual({ body, token });
      else first.set(item.execution_id, { body, token });
    }
    expect(new Set([...first.values()].map(r => r.token)).size).toBe(cut === "pop" ? 1 : 2);
  });
}

test("the replay assumptions match the proxy_usage DDL and FINAL reader", () => {
  const sql = readFileSync(new URL("../../schema/002_proxy_usage.sql", import.meta.url), "utf8");
  expect(sql).toContain("ENGINE = ReplacingMergeTree(ingested_at)");
  expect(sql).toContain("PARTITION BY toYYYYMM(ts)");
  expect(sql).toContain("ORDER BY (credential, toDate(ts), ts, execution_id)");
  expect(sql).toContain("non_replicated_deduplication_window = 10000");
  expect(readFileSync(new URL("../../schema/005_views.sql", import.meta.url), "utf8"))
    .toContain("FROM tokenlayer.proxy_usage FINAL");
});
