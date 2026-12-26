import { expect, test } from "bun:test";
import { refusedUrl } from "../support/refused-port";
import { costOf, priceFor } from "../../src/dashboard/prices";

const model = "claude-sonnet-5-5";
const latest = new Date().toISOString();

async function run(url: string, args: string[]) {
  const child = Bun.spawn(["./bin/tokenlayer", "read-cost", ...args], {
    env: {
      PATH: process.env.PATH,
      TOKENLAYER_ENV_FILES: "",
      CLICKHOUSE_URL: url,
      CLICKHOUSE_USER: "fixture-reader",
      CLICKHOUSE_PASSWORD: "fixture-password",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  return { code, out, err };
}

function clickHouse(reply: (sql: string) => Response) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const sql = await request.text();
      if (!sql.startsWith("SELECT ") || !sql.includes("FROM tokenlayer.proxy_usage FINAL")) {
        return new Response("expected read-only query", { status: 400 });
      }
      return reply(sql);
    },
  });
}

function rows(values: object[]) {
  return new Response(values.map(value => JSON.stringify(value)).join("\n"));
}

const routeCases = [
  { types: ["oauth"], route: "subscription", oauth: 3, api_key: 0, other: 0 },
  { types: ["api_key"], route: "metered", oauth: 0, api_key: 3, other: 0 },
  { types: ["oauth", "api_key", "unknown"], route: "mixed", oauth: 3, api_key: 3, other: 3 },
  { types: ["unknown"], route: "unknown", oauth: 0, api_key: 0, other: 3 },
  { types: [], route: "unknown", oauth: 0, api_key: 0, other: 0 },
];

for (const { types, route, oauth, api_key, other } of routeCases) {
  test(`reports ${route} from ${types.join(", ") || "an empty window"}`, async () => {
    const server = clickHouse(sql => {
      expect(sql).toContain("INTERVAL 14 DAY");
      return rows(types.map(auth_type => ({ auth_type, requests: "3", last_ms: String(Date.parse(latest)) })));
    });
    try {
      const result = await run(server.url.origin, ["--model", model]);
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
      expect(JSON.parse(result.out)).toMatchObject({
        model, route, route_basis: { oauth, api_key, other, window_days: 14, last_ts: types.length ? latest : null },
        tokens_per_image: null, tokens_per_image_basis: null, usd_per_image: null,
        weekly_pct_per_mtok: null, weekly_basis: null,
      });
    } finally {
      server.stop(true);
    }
  });
}

for (const requestedModel of [model, "unpriced-model"]) {
  test(`measures session tokens and list price for ${requestedModel}`, async () => {
    const server = clickHouse(sql => {
      expect(sql).toContain(`model = '${requestedModel}'`);
      if (!sql.includes("GROUP BY session_id")) {
        expect(sql).toContain("INTERVAL 5 DAY");
        return rows([]);
      }
      expect(sql).toContain("session_id IN ('s1', 's2')");
      return rows([
        { session_id: "s1", requests: "2", input: "80", cacheWrite: "40", cacheRead: "60", output: "20" },
        { session_id: "s2", requests: "3", input: "160", cacheWrite: "0", cacheRead: "20", output: "20" },
      ]);
    });
    try {
      const result = await run(server.url.origin, [
        "--model", requestedModel, "--session", "s1:1", "--session", "s2:3", "--days", "5",
      ]);
      expect(result.code).toBe(0);
      const output = JSON.parse(result.out);
      expect(output.tokens_per_image).toBe(100);
      expect(output.tokens_per_image_basis).toEqual({
        sessions: 2, images: 4, requests: 5, tokens: 400, source: "proxy_usage sessions",
      });
      const rates = priceFor(requestedModel);
      if (rates) {
        expect(output.usd_per_image).toBeCloseTo(costOf({ input: 240, cacheWrite: 40, cacheRead: 80, output: 40 }, rates) / 4, 12);
      } else {
        expect(output.usd_per_image).toBeNull();
      }
    } finally {
      server.stop(true);
    }
  });
}

test("leaves per-image values unmeasured if a session has no matching requests", async () => {
  const server = clickHouse(sql => rows(sql.includes("GROUP BY session_id")
    ? [{ session_id: "s1", requests: "1", input: "100", cacheWrite: "0", cacheRead: "0", output: "1" }]
    : []));
  try {
    const result = await run(server.url.origin, ["--model", model, "--session", "s1:1", "--session", "s2:9"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({
      tokens_per_image: null, tokens_per_image_basis: null, usd_per_image: null,
    });
  } finally {
    server.stop(true);
  }
});

test("query errors and unreachable ClickHouse return exit 2 without diagnostics from the server", async () => {
  const server = clickHouse(() => new Response("fixture-password private diagnostic", { status: 500 }));
  const url = server.url.origin;
  try {
    const result = await run(url, ["--model", model]);
    expect(result).toEqual({
      code: 2, out: '{"error":"TOKENLAYER_UNREACHABLE: could not read proxy_usage"}\n', err: "",
    });
  } finally {
    server.stop(true);
  }
  const result = await run(refusedUrl, ["--model", model]);
  expect(result.code).toBe(2);
  expect(JSON.parse(result.out).error).toStartWith("TOKENLAYER_UNREACHABLE:");
});
