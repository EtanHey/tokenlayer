import { redactText } from "./redact";

export type ClickHouseConfig = {
  url: string;
  user: string;
  password: string;
  database: string;
};

/** Admit fixed-schema work and return the same client; explicit generic tables bypass this guard. */
export function fixed<T extends { config: Pick<ClickHouseConfig, "database"> }>(ch: T, table = "proxy_usage"): T {
  if (["session_events", "proxy_usage", "archaeology_sample", "ship_heartbeat", "vendor_usage", "usage_daily", "usage_hourly", "usage_daily_runs"].includes(table) && ch.config.database !== "tokenlayer") throw new Error("CLICKHOUSE_DATABASE_UNSUPPORTED");
  return ch;
}

// JSONEachRow accepts String bytes without requiring UTF-8. Keep source bytes out of JS decoding.
export const RAW_BYTES = Symbol("source line bytes");
const shortEscapes: Record<string, string> = { '"': '\\"', "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t" };
export function encodeRow(row: unknown): Buffer {
  const bytes = (row as { [RAW_BYTES]?: Buffer })[RAW_BYTES];
  if (!bytes) return Buffer.from(JSON.stringify(row));
  const fields = Object.entries(row as Record<string, unknown>).map(([key, value]) => {
    if (key !== "raw") return Buffer.from(`${JSON.stringify(key)}:${JSON.stringify(value)}`);
    const escaped = bytes.toString("latin1").replace(/[\x00-\x1f"\\]/g,
      (c) => shortEscapes[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
    return Buffer.from(`"raw":"${escaped}"`, "latin1");
  });
  return Buffer.concat([Buffer.from('{'), ...fields.flatMap((f, i) => i ? [Buffer.from(','), f] : [f]), Buffer.from('}')]);
}

/**
 * Tables where a retried batch is stored again instead of being skipped. ClickHouse 26.10 writes an insert's token
 * before it commits the rows, so after a kill between the two it answers OK to the retry and stores nothing
 * (https://github.com/ClickHouse/ClickHouse/issues/122275), and ship and drain then drop their own copy.
 * Readers must tolerate both copies, permanently for Fable (insert-kill and retry-kill integration tests).
 * See docs/telemetry.md, "Drain guarantees", for which copy survives.
 */
const RETRIES_STORE_AGAIN = new Set(["session_events", "proxy_usage", "systemone_calls", "raw_documents", "fable_switch_events", "vendor_usage"]);

export function setInsertDeduplication(params: URLSearchParams, table: string, dedupToken?: string) {
  if (dedupToken) params.set("insert_deduplication_token", dedupToken);
  // 26.10 ignores insert_deduplicate=0 unless deduplicate_insert is backward_compatible_choice.
  if (RETRIES_STORE_AGAIN.has(table)) params.set("deduplicate_insert", "disable");
}

/** Minimal ClickHouse HTTP client: JSONEachRow inserts and plain queries. */
export class ClickHouse {
  constructor(readonly config: ClickHouseConfig) {}

  static fromEnv(env: Record<string, string | undefined> = process.env): ClickHouse {
    return new ClickHouse({
      url: env.CLICKHOUSE_URL ?? "http://127.0.0.1:8123",
      user: env.CLICKHOUSE_USER ?? "default",
      password: env.CLICKHOUSE_PASSWORD ?? "",
      database: env.CLICKHOUSE_DB ?? "tokenlayer",
    });
  }

  /**
   * POST and read the whole response. ClickHouse can answer HTTP 200 and still fail
   * (https://clickhouse.com/docs/interfaces/http#http-response-codes-caveats), so every call sets
   * wait_end_of_query=1 (errors then get a real status) and still checks X-ClickHouse-Exception-Code.
   * Error text is redacted: ClickHouse echoes the rows it could not parse.
   */
  protected async post(what: string, params: URLSearchParams, body: string | Buffer, bodyIsResult: boolean, signal?: AbortSignal, timeout?: false, headers?: (h: Headers) => void): Promise<string> {
    params.set("wait_end_of_query", "1");
    const res = await fetch(`${this.config.url}/?${params}`, { method: "POST", signal, ...(timeout === false ? { timeout } : {}), headers: { "X-ClickHouse-User": this.config.user, "X-ClickHouse-Key": this.config.password }, body: typeof body === "string" ? body : new Uint8Array(body) });
    const text = await res.text();
    const code = res.headers.get("x-clickhouse-exception-code");
    // An insert answers with an empty body, so any exception text in it means the insert failed.
    if (!res.ok || code || (!bodyIsResult && /DB::Exception/.test(text))) {
      throw new Error(`clickhouse ${what} failed: HTTP ${res.status}${code ? ` exception ${code}` : ""} ${redactText(text).slice(0, 300)}`);
    }
    headers?.(res.headers);
    return text;
  }

  /**
   * Insert synchronously. `dedupToken` makes a retried batch a no-op on the server
   * (tables set non_replicated_deduplication_window), except for RETRIES_STORE_AGAIN, where the server ignores it.
   * Resolves only once ClickHouse confirmed the insert.
   */
  async insert(table: string, rows: readonly unknown[], dedupToken?: string, signal?: AbortSignal): Promise<void> {
    // Keep the generic client available for parameterized raw-document storage and exports.
    fixed(this, table);
    if (rows.length === 0) return;
    const params = new URLSearchParams({ query: `INSERT INTO ${this.config.database}.${table} FORMAT JSONEachRow`, async_insert: "0" });
    setInsertDeduplication(params, table, dedupToken);
    // session_events has a partition per day, and Antigravity rows are kept for ever: a replay can span over 100 days.
    if (table === "session_events") params.set("max_partitions_per_insert_block", "0");
    const body = Buffer.concat(rows.flatMap((r) => [encodeRow(r), Buffer.from("\n")]));
    await this.post(`insert into ${table}`, params, body, false, signal);
  }

  /**
   * Run a statement; returns the response body as text. `queryId` names it on the server, so it can be killed.
   * ClickHouse sends nothing until the statement ends, and Bun's fetch gives up on a silent request after 5 to 6 minutes.
   * `timeout: false` turns that off, for a statement that may run longer and that the caller watches itself.
   * `headers` is handed the headers of a good answer.
   */
  async exec(sql: string, opts: { queryId?: string; signal?: AbortSignal; timeout?: false; headers?: (h: Headers) => void } | AbortSignal = {}): Promise<string> {
    const { queryId, signal, timeout, headers } = opts instanceof AbortSignal ? { signal: opts } : opts;
    return this.post("query", new URLSearchParams(queryId ? { query_id: queryId } : {}), sql, true, signal, timeout, headers);
  }

  async queryJSON<T = Record<string, unknown>>(sql: string, opts: { signal?: AbortSignal } | AbortSignal = {}): Promise<T[]> {
    const text = await this.exec(`${sql}\nFORMAT JSONEachRow`, opts);
    return text
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as T);
  }
}
