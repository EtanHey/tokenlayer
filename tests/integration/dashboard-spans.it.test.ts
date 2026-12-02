// Dashboard v3 B on a real throwaway ClickHouse: each span's SQL runs, buckets and windows land where the page expects,
// and "Both Macs" counts a conversation seen on both Macs once. Fixtures are relative to ClickHouse's own clock.
import { afterAll, expect } from "bun:test";
import { applySchema } from "../../src/lib/schema";
import { startLocalClickHouse, type LocalClickHouse } from "../../src/lib/local-clickhouse";
import { metricsSQL } from "../../src/dashboard/server";
import { AGENT_SPANS, TOKEN_SPANS, agents, agentsBoth, agentsNowSQL, agentsSpanSQL, bucketIndex, spanBuckets, spendSpanSQL }
  from "../../src/dashboard/overview";
import { beforeAll, test } from "../support/clickhouse-gate";

let ch: LocalClickHouse;
beforeAll(async () => { ch = await startLocalClickHouse({ prepare: applySchema }); }, 40_000);
afterAll(async () => { await ch?.stop(); });
const H = 3_600_000, D = 24 * H;
const at = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
let serial = 0;
function event(machine: string, session_id: string, ms: number, project = "p") {
  return { machine, harness: "claude", path: `/s/${machine}/${session_id}.jsonl`, generation: "g", byte_offset: ++serial,
    content_hash: "h" + serial, line_bytes: 1, ts: at(ms), session_id, project,
    cwd: "/workspace/" + project, type: "assistant", role: "assistant", raw: "{}" };
}
function request(session_id: string, ms: number, total_tokens: number, credential = "c1") {
  return { ts: at(ms), execution_id: "e" + ++serial, request_id: "r" + serial, hub: "m1", credential,
    provider: "claude", model: "claude-opus-5-5", session_id, total_tokens };
}
const clock = async () => Number((await ch.client.queryJSON<any>("SELECT toUnixTimestamp64Milli(now64(3)) AS now"))[0].now);

test("Both Macs counts a conversation seen on both Macs once, on 7 d and 30 d", async () => {
  // All three writes inside one hour (and one six-hour bar), within the last five minutes.
  const now = await clock(), t = now % H < 3000 ? Math.floor(now / H) * H - 10_000 : now - 3000;
  // "shared" writes from both Macs in the same hour; "solo" only from the M1; "old" is 20 days back on the M4.
  await ch.client.insert("session_events", [event("m1", "shared", t), event("m4", "shared", t + 1000),
    event("m1", "solo", t + 2000), event("m4", "old", now - 20 * D)]);
  const current = await ch.client.queryJSON<any>(agentsNowSQL);
  for (const span of ["7d", "30d"] as const) {
    const hourly = await ch.client.queryJSON<any>(agentsSpanSQL(span));
    const macs = agents({ now, current, beats: [], hourly, span });
    const both = agentsBoth({ now, current, hourly, macs, span });
    const [m1, m4] = macs;
    expect(m1!.hours).toHaveLength(AGENT_SPANS[span].hours / AGENT_SPANS[span].bucketHours);
    const i = bucketIndex(spanBuckets(AGENT_SPANS[span], now), t);
    expect([m1!.hours[i], m4!.hours[i], both.hours[i]]).toEqual([2, 1, 2]);
    // The 20-day-old conversation exists only on the 30-day span.
    expect(both.hours.reduce((a, b) => a + b, 0)).toBe(span === "30d" ? 3 : 2);
  }
  expect([current.find(r => r.machine === "")?.running_now, current.find(r => r.machine === "m1")?.running_now].map(Number)).toEqual([2, 2]);
});

test("tokens per bar: every span's rows land in the bar the page draws", async () => {
  const now = await clock();
  await ch.client.insert("proxy_usage", [request("tok", now - 60_000, 5, "ck"), request("tok", now - 3 * D, 7, "ck"),
    request("tok", now - 20 * D, 11, "ck"), request("tok", now - 40 * D, 13, "ck")]);
  for (const [span, expected] of [["48h", 5], ["7d", 12], ["30d", 23]] as const) {
    const rows = (await ch.client.queryJSON<any>(metricsSQL(span))).filter(r => r.credential === "ck");
    const buckets = spanBuckets(TOKEN_SPANS[span], Date.now());
    const toMs = (v: string) => Date.parse(v.replace(" ", "T") + "Z");
    // Each row's bar start is one of the page's bars exactly.
    for (const r of rows) expect(buckets).toContain(toMs(r.hour));
    expect(rows.reduce((n, r) => n + Number(r.tokens), 0)).toBe(expected);
    // The newest row sits in the bar holding its own time (the previous bar in an hour's first minute).
    expect(bucketIndex(buckets, toMs(rows.at(-1).hour))).toBe(bucketIndex(buckets, now - 60_000));
  }
});

test("spend: last week and 30 days take only their own requests", async () => {
  const [w] = await ch.client.queryJSON<any>(`SELECT toUnixTimestamp64Milli(
    toDateTime64(toStartOfWeek(now64(3), 1, 'Asia/Jerusalem'), 3, 'Asia/Jerusalem')) AS start`);
  const week = Number(w.start), now = await clock();
  await ch.client.insert("session_events", [event("m1", "lw", week - 3 * D, "lastweek-folder"),
    event("m1", "tw", now - 60_000, "thisweek-folder"), event("m1", "mo", now - 25 * D, "month-folder")]);
  await ch.client.insert("proxy_usage", [request("lw", week - 3 * D + 1000, 40), request("tw", now - 30_000, 2),
    request("mo", now - 25 * D + 1000, 300)]);
  const tokens = async (span: "week" | "lastweek" | "30d") => Object.fromEntries((await ch.client.queryJSON<any>(spendSpanSQL(span)))
    .map(r => [r.project, Number(r.tokens)]));
  const [thisWeek, lastWeek, month] = await Promise.all([tokens("week"), tokens("lastweek"), tokens("30d")]);
  expect(thisWeek["thisweek-folder"]).toBe(2);
  expect(thisWeek["lastweek-folder"]).toBeUndefined();
  expect(lastWeek["lastweek-folder"]).toBe(40);
  expect(lastWeek["thisweek-folder"]).toBeUndefined();
  expect(month["month-folder"]).toBe(300);
  expect(month["lastweek-folder"]).toBe(40);
  expect(month["thisweek-folder"]).toBe(2);
});

// R-265 nit 4: the heading says "Claude through the hub", so only Claude rows count; and a closed week stays closed: a
// folder first seen this week does not re-attribute last week's requests (nor does reading it scan this week's events).
test("spend counts only Claude rows, and last week reads no folder from this week", async () => {
  const [w] = await ch.client.queryJSON<any>(`SELECT toUnixTimestamp64Milli(
    toDateTime64(toStartOfWeek(now64(3), 1, 'Asia/Jerusalem'), 3, 'Asia/Jerusalem')) AS start`);
  const week = Number(w.start), now = await clock();
  const tokens = async (span: "week" | "lastweek" | "30d") => Object.fromEntries((await ch.client.queryJSON<any>(spendSpanSQL(span)))
    .map(r => [r.project, Number(r.tokens)]));
  const noFolder = (await tokens("lastweek"))["(no folder recorded)"] ?? 0; // earlier tests share this ClickHouse
  await ch.client.insert("session_events", [event("m1", "cx", now - 60_000, "codex-folder"),
    event("m1", "late", Math.max(week + 1000, now - 50_000), "late-folder")]);
  await ch.client.insert("proxy_usage", [{ ...request("cx", now - 30_000, 77), provider: "codex", model: "gpt-5.5" },
    request("late", week - 2 * D, 5)]);
  const [thisWeek, lastWeek, month] = await Promise.all([tokens("week"), tokens("lastweek"), tokens("30d")]);
  for (const t of [thisWeek, month]) expect(t["codex-folder"]).toBeUndefined();
  expect(lastWeek["late-folder"]).toBeUndefined();
  expect(lastWeek["(no folder recorded)"]).toBe(noFolder + 5);
});
