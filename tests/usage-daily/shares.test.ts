import { expect, test } from "bun:test";
import type { ClickHouse } from "../../src/lib/clickhouse";
import { refreshShares } from "../../src/usage-daily/shares";
import { DAILY_COUNTERS } from "../../src/usage-daily/types";
import { recentDay } from "../support/recent-day";

const day = recentDay(2), partition = day.replaceAll("-", "");
const path = { machine: "fixture", path: "/fixture.jsonl" };
const first = `${partition}_1_1_0`, second = `${partition}_2_2_0`;

// Copy the first insert (including ingested_at) into a spare table, then append
// another distinct 100-token message to the original. EXCHANGE twice around
// the checksum SELECT alone. Neither exchange rewrites the original parts.
function reader(parts: string[], exchange = false, rows = parts.length) {
  const reads: string[] = [];
  const ch = {
    async queryJSON(sql: string) {
      if (sql.includes("FROM system.tables")) return [{ id: "original", max_query_size: 262144 }];
      if (sql.includes("FROM system.parts")) {
        reads.push("parts");
        return [{ partition_id: partition, signature: parts.join(","),
          parts: sql.includes("groupArrayIf(name, rows > 0) AS parts") ? parts : undefined }];
      }
      const shares = sql.includes("groupUniqArray(context_session)");
      if (!shares && !sql.startsWith("SELECT e._partition_id")) throw new Error("unexpected query");
      reads.push(shares ? "shares" : "checksums");
      const snapshot = exchange && !shares ? [first] : parts;
      const n = exchange && !shares ? 1 : rows, checksum = n === 1 ? "123" : "579";
      if (!shares) return [{ ...path, partition, checksum, last_day: day, n,
        parts: sql.includes("groupUniqArray(e._part) AS parts") ? snapshot : undefined }];
      const counters = Object.fromEntries(DAILY_COUNTERS.flatMap(k => [[k, 0], [`gits_${k}`, 0]]));
      return [
        { ...path, day: "", seen: [[partition, checksum, day, n]] },
        { ...path, day, harness: "claude", client: "claude-code", project: "fixture",
          model: "fixture", sessions: ["fixture"], messages: n, ...counters, input_tokens: n * 100 },
      ];
    },
  } as unknown as ClickHouse;
  return { ch, reads };
}

test("a checksum-only table exchange cannot pin 100 tokens over a stable 200", async () => {
  const cached = await refreshShares(reader([first]).ch, null, day);
  expect([...cached.shares.values()][0]!.shares![0]!.input_tokens).toBe(100);
  const race = reader([first, second], true);
  const transient = await refreshShares(race.ch, cached.state, day);
  expect(race.reads).toEqual(["parts", "checksums", "parts"]);
  const stable = reader([first, second]);
  const recovered = await refreshShares(stable.ch, transient.state, day);
  expect([...recovered.shares.values()][0]!.shares![0]!.input_tokens).toBe(200);
  expect(recovered.pathsRead).toBe(1);
  const unchanged = reader([first, second]);
  expect((await refreshShares(unchanged.ch, recovered.state, day)).pathsRead).toBe(0);
  expect(unchanged.reads).toEqual(["parts"]);
});

test("a merge with identical rows keeps shares and trusts the merged part next time", async () => {
  const cached = await refreshShares(reader([first, second]).ch, null, day);
  const merged = reader([`${partition}_1_2_1`], false, 2);
  const next = await refreshShares(merged.ch, cached.state, day);
  expect(next.pathsRead).toBe(0);
  expect([...next.shares.values()][0]!.shares![0]!.input_tokens).toBe(200);
  await refreshShares(merged.ch, next.state, day);
  expect(merged.reads).toEqual(["parts", "checksums", "parts", "parts"]);
});

test("parts containing only undated rows do not force perpetual checksum reads", async () => {
  let checks = 0;
  const ch = {
    async queryJSON(sql: string) {
      if (sql.includes("FROM system.tables")) return [{ id: "original", max_query_size: 262144 }];
      if (sql.includes("FROM system.parts")) return ["197001", "19700101"].map(partition_id =>
        ({ partition_id, signature: "undated", parts: [`${partition_id}_1_1_0`] }));
      checks++;
      return [];
    },
  } as unknown as ClickHouse;
  const cached = await refreshShares(ch, null, day);
  await refreshShares(ch, cached.state, day);
  expect(checks).toBe(1);
});
