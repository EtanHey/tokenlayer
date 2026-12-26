import { expect, test } from "bun:test";
import { ClickHouse } from "../../src/lib/clickhouse";

function fixture(body = "", exception?: string) {
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      requests++;
      await req.text();
      return new Response(body, { headers: exception ? { "X-ClickHouse-Exception-Code": exception } : {} });
    },
  });
  const client = ClickHouse.fromEnv({ CLICKHOUSE_URL: server.url.origin });
  return { client, requests: () => requests, stop: () => server.stop(true) };
}

test("an empty HTTP 200 insert response still reports the exception header", async () => {
  const f = fixture("", "209");
  try {
    await expect(f.client.insert("proxy_usage", [{ a: 1 }])).rejects.toThrow("HTTP 200 exception 209");
  } finally { f.stop(); }
});

test("queryJSON treats DB::Exception as row data unless the header reports failure", async () => {
  const row = { message: "DB::Exception" };
  const body = JSON.stringify(row) + "\n";
  const ok = fixture(body);
  try {
    expect(await ok.client.queryJSON("SELECT message FROM diagnostics")).toEqual([row]);
  } finally { ok.stop(); }
  const failed = fixture(body, "241");
  try {
    await expect(failed.client.queryJSON("SELECT message FROM diagnostics")).rejects.toThrow("HTTP 200 exception 241");
  } finally { failed.stop(); }
});

test.each([
  "session_events", "proxy_usage", "archaeology_sample", "ship_heartbeat", "vendor_usage", "usage_daily", "usage_daily_runs",
])("%s refuses the wrong database before reading rows or sending HTTP", async table => {
  const f = fixture();
  const refused = /^CLICKHOUSE_DATABASE_UNSUPPORTED$/;
  try {
    const other = new ClickHouse({ ...f.client.config, database: "other" });
    const unreadable = { get length(): never { throw Error("rows accessed"); } } as unknown as readonly unknown[];
    await expect(other.insert(table, unreadable)).rejects.toThrow(refused);
    await expect(other.insert(table, [{ a: 1 }])).rejects.toThrow(refused);

    await f.client.insert(table, []);
    f.client.config.database = "other";
    await expect(f.client.insert(table, [])).rejects.toThrow(refused);
    expect(f.requests()).toBe(0);
  } finally { f.stop(); }
});
