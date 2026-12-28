// The Claude routing page's questions on a real throwaway ClickHouse, through the login the dashboard has on the hub (its
// limits and rights are those of config/clickhouse.xml.template): every part is answered, and who served comes out as
// stored, without the requests that failed.
import { afterAll, expect } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configureClient } from "../../scripts/deploy/deploy";
import { ClickHouse } from "../../src/lib/clickhouse";
import { parseEnv } from "../../src/lib/env";
import { labelHash } from "../../src/lib/hash";
import { applySchema } from "../../src/lib/schema";
import { spanBuckets } from "../../src/dashboard/overview";
import { metricsSQL } from "../../src/dashboard/server";
import { routingAnswer, servedSQL } from "../../src/routing/answer";
import { beforeAll, test } from "../support/clickhouse-gate";
import { deployServer } from "../support/deploy-server";
import { temporaryHome } from "../support/temporary-home";

const MIN = 60_000, H = 60 * MIN;
let server: Awaited<ReturnType<typeof deployServer>> | undefined, reader: ClickHouse, writer: ClickHouse;
let home: ReturnType<typeof temporaryHome> | undefined;
beforeAll(async () => {
  home = temporaryHome();
  const root = home.path;
  for (const dir of ["Library/Application Support/tokenlayer/clickhouse", "Library/Logs/tokenlayer"]) mkdirSync(join(root, dir), { recursive: true });
  configureClient("m1", "http://127.0.0.1:8123", root);
  server = await deployServer(root);
  reader = new ClickHouse({ ...server.reader.config, database: "tokenlayer" });
  const login = parseEnv(readFileSync(join(root, ".config/tokenlayer/clickhouse-writer.env"), "utf8")); // made by configureClient just now
  writer = new ClickHouse({ ...reader.config, user: login.CLICKHOUSE_USER!, password: login.CLICKHOUSE_PASSWORD! });
  await applySchema(writer);
}, 40_000);
afterAll(async () => {
  try { server?.proc.kill("SIGKILL"); await server?.proc.exited; }
  finally { home?.[Symbol.dispose](); }
});

test("future requests cannot displace a current session in either routing list", async () => {
  const { sessionsSQL } = await import("../../src/dashboard/advice");
  const now = Math.floor(Date.now() / H) * H;
  await writer.exec("TRUNCATE TABLE tokenlayer.proxy_usage");
  const current = Array.from({ length: 10 }, (_, i) => "current-" + i);
  await writer.insert("proxy_usage", [...current, "future"].map((session_id, i) => ({
    execution_id: session_id, session_id, provider: "claude", model: "claude-opus-5-5", total_tokens: i + 1,
    ts: new Date(now + (i === 10 ? MIN : -MIN)).toISOString().replace("T", " ").replace("Z", ""),
  })));
  const lists = [];
  for (const hours of [3, 24]) {
    const rows = await reader.queryJSON<{ session_id: string }>(sessionsSQL(hours, now));
    lists.push(rows.map(r => r.session_id).sort());
  }
  await writer.exec("TRUNCATE TABLE tokenlayer.proxy_usage");
  expect(lists).toEqual([current, current]);
}, 40_000);

test("a fast clock cannot hide an earlier success in its slot, and the next read picks it up", async () => {
  const at = Math.floor(Date.now() / H) * H + MIN;
  await writer.insert("proxy_usage", [at, at + 3000].map((t, i) => ({
    execution_id: "slot-" + i, provider: "claude", credential: "a",
    ts: new Date(t).toISOString().replace("T", " ").replace("Z", ""),
  })));
  try {
    for (const end of [at, at + 3000]) {
      const rows = await reader.queryJSON<{ last: number }>(servedSQL(at, end));
      expect(rows.map(r => Number(r.last))).toEqual([end]);
    }
  } finally { await writer.exec("TRUNCATE TABLE tokenlayer.proxy_usage"); }
}, 40_000);

test("every part is answered through the hub's reader login, and who served is what the requests say", async () => {
  const now = Date.now(), sql = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
  const rows = (["a", "b"] as const).flatMap((id) => Array.from({ length: 30 }, (_, i) => ({ t: now - (id === "a" ? 6 : 3) * H + i * 5 * MIN, id, failed: false, status: 0 })))
    // b refused a request in the middle of a's stretch: it did not serve then.
    .concat([{ t: now - 5 * H, id: "b", failed: true, status: 429 }]);
  await writer.insert("proxy_usage", rows.map((r, i) => ({ execution_id: "e" + i, ts: sql(r.t), credential: labelHash(r.id), provider: "claude", model: "claude-opus-5-5", session_id: "s" + r.id, total_tokens: r.failed ? 0 : 100, failed: r.failed, status_code: r.status })));
  const card = (id: string, rank: number) => ({ key: labelHash(id), name: id, handle: null, ids: [id], gone: null, models: ["claude-opus-5-5"], rank, out: false, fable: false, week: null, pauses: [], five: null, saved: { left: null, kind: null, until: null, used: null, checked: null } });
  const read = routingAnswer(reader, { limits: { plan: () => undefined, fresh: async () => { throw Error("not here"); } }, tokensSQL: metricsSQL, nameThreads: (all) => all.map((r) => ({ title: r.session_id, where: "", t3: false, threadId: null, copy: null })),
    hub: async () => ({ applied: "ON", reason: "", mode: "partition", rule: "reset", when: "reset", changing: false, fable: null, accounts: [card("a", 1), card("b", 0)], events: [], lost: 0 }) });
  let a = await read();
  while (read.working()) { await Bun.sleep(5); a = await read(); }
  expect([a.failed, a.wait]).toEqual([["plan"], []]);
  const span = (id: string) => a.accounts!.find((c) => c.name === id)!.served.map((s) => s.map((t) => Math.round((t - now) / H * 2) / 2));
  expect([span("a"), span("b")]).toEqual([[[-6, -3.5]], [[-3, -0.5]]]);
  expect(Math.abs(a.since! - rows[0]!.t)).toBeLessThan(2);
  const day = a.bars["48h"]!.by[labelHash("b")]!;
  expect([day.fam.opus!.reduce((x, y) => x + y, 0), day.limits!.reduce((x, y) => x + y, 0)]).toEqual([3000, 1]);
  expect(a.threads["3h"]!.rows.map((r) => r.title)).toContain("sb");
  expect(a.projects.week!.rows.reduce((n, r) => n + r.tokens, 0)).toBeGreaterThan(0);
  // The last request that went through, to the millisecond, and no request without an account.
  const last = (id: string) => a.accounts!.find((c) => c.name === id)!.last! - rows.filter((r) => r.id === id && !r.failed).at(-1)!.t;
  expect([last("a"), last("b"), a.loose, a.loose_last]).toEqual([0, 0, [], null]);
}, 40_000);

test("weeks, days and bars are those of the one who asks, although the store's clock is still in the week before", async () => {
  await writer.exec("TRUNCATE TABLE tokenlayer.proxy_usage");
  const weekday = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", weekday: "short" });
  // The Monday 00:00 that comes next, in Israel: ahead of the store's clock.
  const real = Date.now, week = spanBuckets({ hours: 10 * 24, bucketHours: 24 }, real() + 8 * 24 * H).find((t) => t > real() && weekday.format(t) === "Mon")!;
  const sql = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", ""), id = labelHash("a");
  expect(week).toBeGreaterThan(real());
  // One request an hour before that Monday, one a second after it, and one of nobody the hub knows.
  await writer.insert("proxy_usage", [[week - H, 100, id], [week + 1_000, 7, id], [week + 2_000, 3, ""]].map(([t, n, credential], i) => ({ execution_id: "w" + i, ts: sql(t as number), credential, provider: "claude", model: "claude-opus-5-5", session_id: "s", total_tokens: n, failed: false, status_code: 0 })));
  const card = { key: id, name: "a", handle: null, ids: ["a"], gone: null, models: ["claude-opus-5-5"], rank: 1, out: false, fable: false, week: null, pauses: [], five: null, saved: { left: null, kind: null, until: null, used: null, checked: null } };
  const read = routingAnswer(reader, { limits: { plan: () => undefined, fresh: async () => { throw Error("not here"); } }, tokensSQL: metricsSQL, nameThreads: (all) => all.map((r) => ({ title: r.session_id, where: "", t3: false, threadId: null, copy: null })),
    hub: async () => ({ applied: "ON", reason: "", mode: "partition", rule: "reset", when: "reset", changing: false, fable: null, accounts: [card], events: [], lost: 0 }) });
  try {
    Date.now = () => week + 5_000;
    let a = await read();
    while (read.working()) { await Bun.sleep(5); a = await read(); }
    const tokens = (w: "week" | "lastweek") => a.projects[w]!.rows.reduce((n, r) => n + r.tokens, 0);
    expect([a.failed, tokens("week"), tokens("lastweek")]).toEqual([["plan"], 10, 100]);
    // The newest bar of each span holds what came after midnight, and the hour before is in the one before it.
    for (const span of ["48h", "7d", "30d"] as const) expect([span, a.bars[span]!.by[id]!.fam.opus!.slice(-2)]).toEqual([span, [100, 7]]);
    expect([a.accounts![0]!.last! - week, a.loose.length, a.loose_last! - week]).toEqual([1_000, 1, 2_000]);
  } finally { Date.now = real; }
}, 40_000);
