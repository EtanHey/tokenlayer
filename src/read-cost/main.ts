import { costOf, priceFor, type TokenCounts } from "../dashboard/prices";
import { ClickHouse } from "../lib/clickhouse";
import { sanitizeOutput, writeErr, writeOut } from "../lib/egress";
import { loadEnvFiles } from "../lib/env";

const usage = "tokenlayer read-cost --model <model-id> [--session <session_id>:<images>]... [--days <N>]";
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]*$/;

type Options = { model: string; days: number; sessions: Map<string, number> };
type RouteRow = { auth_type: string; requests: string; last_ms: string };
type SessionRow = { session_id: string; requests: string } & Record<keyof TokenCounts, string>;

function positiveInteger(value: string): number {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) throw new Error("expected a positive integer");
  return n;
}

function parseOptions(args: string[]): Options {
  let model: string | undefined;
  let days: number | undefined;
  const sessions = new Map<string, number>();
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (!value) throw new Error(usage);
    if (flag === "--model" && model === undefined && identifier.test(value)) {
      model = value;
    } else if (flag === "--days" && days === undefined) {
      days = positiveInteger(value);
    } else if (flag === "--session") {
      const split = value.lastIndexOf(":");
      const id = value.slice(0, split);
      if (split < 1 || !identifier.test(id) || sessions.has(id)) throw new Error("invalid or duplicate session");
      sessions.set(id, positiveInteger(value.slice(split + 1)));
    } else {
      throw new Error(usage);
    }
  }
  if (model === undefined) throw new Error(usage);
  return { model, days: days ?? 14, sessions };
}

function counter(value: string | number): number {
  const n = Number(value);
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(n)) throw new Error("invalid proxy_usage counter");
  return n;
}

async function readCost(ch: ClickHouse, { model, days, sessions }: Options) {
  // parseOptions restricts identifiers to characters that are literal inside a SQL string.
  const forModel = `FROM tokenlayer.proxy_usage FINAL WHERE model = '${model}'`;
  const queryOptions = AbortSignal.timeout(15_000);
  const routes = await ch.queryJSON<RouteRow>(`SELECT auth_type, count() AS requests,
    toUnixTimestamp64Milli(max(ts)) AS last_ms
    ${forModel} AND ts >= now64(3) - INTERVAL ${days} DAY AND ts <= now64(3)
    GROUP BY auth_type`, queryOptions);

  const auth = { oauth: 0, api_key: 0, other: 0 };
  let lastMs: number | null = null;
  for (const row of routes) {
    const kind = row.auth_type === "oauth" || row.auth_type === "api_key" ? row.auth_type : "other";
    auth[kind] += counter(row.requests);
    lastMs = Math.max(lastMs ?? 0, counter(row.last_ms));
  }
  const route = auth.oauth ? (auth.api_key ? "mixed" : "subscription") : auth.api_key ? "metered" : "unknown";
  const notes = [
    "Weekly utilization is account-wide. Proxy headers cannot isolate this model's usage or traffic outside the proxy.",
  ];
  const sample = sessions.size ? await readSessions(ch, forModel, sessions, queryOptions, notes) : null;
  const rates = priceFor(model);
  if (sample && !rates) notes.push("This model has no list price in TokenLayer.");

  return {
    model: sanitizeOutput(model),
    route,
    route_basis: { ...auth, window_days: days, last_ts: lastMs === null ? null : new Date(lastMs).toISOString() },
    tokens_per_image: sample ? sample.basis.tokens / sample.basis.images : null,
    tokens_per_image_basis: sample?.basis ?? null,
    usd_per_image: sample && rates ? costOf(sample.counts, rates) / sample.basis.images : null,
    weekly_pct_per_mtok: null,
    weekly_basis: null,
    notes,
  };
}

async function readSessions(ch: ClickHouse, forModel: string, sessions: Map<string, number>, signal: AbortSignal, notes: string[]) {
  const ids = [...sessions.keys()].map(id => `'${id}'`).join(", ");
  const rows = await ch.queryJSON<SessionRow>(`SELECT session_id, count() AS requests,
    sum(input_tokens) AS input, sum(cache_creation_tokens) AS cacheWrite,
    sum(cache_read_tokens) AS cacheRead, sum(output_tokens) AS output
    ${forModel} AND session_id IN (${ids})
    GROUP BY session_id`, signal);
  const matched = new Set(rows.map(row => row.session_id));
  if ([...sessions.keys()].some(id => !matched.has(id))) {
    notes.push("At least one requested session has no matching model requests. Per-image estimates require every session to match.");
    return null;
  }

  const counts: TokenCounts = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  let requests = 0;
  for (const row of rows) {
    requests += counter(row.requests);
    counts.input += counter(row.input);
    counts.cacheWrite += counter(row.cacheWrite);
    counts.cacheRead += counter(row.cacheRead);
    counts.output += counter(row.output);
  }
  const images = [...sessions.values()].reduce((total, count) => total + count, 0);
  const tokens = counts.input + counts.cacheWrite + counts.cacheRead + counts.output;
  notes.push("Session tokens sum input, cache creation, cache read and output across matching model requests. USD is an API list-price estimate using the same token mix.");
  return { counts, basis: { sessions: sessions.size, images, requests, tokens, source: "proxy_usage sessions" } };
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    writeOut(usage);
    return 0;
  }
  let options: Options;
  try {
    options = parseOptions(args);
  } catch {
    writeErr(usage);
    return 1;
  }
  try {
    const files = process.env.TOKENLAYER_ENV_FILES ?? "~/.config/tokenlayer/clickhouse.env";
    const ch = ClickHouse.fromEnv(loadEnvFiles(files.split(":")));
    // The model is the only free-text input to the result. Redact it before serializing
    // so the diagnostic redactor cannot rewrite structured token and auth counters.
    process.stdout.write(JSON.stringify(await readCost(ch, options)) + "\n");
    return 0;
  } catch {
    writeOut('{"error":"TOKENLAYER_UNREACHABLE: could not read proxy_usage"}');
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
