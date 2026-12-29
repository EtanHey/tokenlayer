import { expect } from "bun:test";
import { startLocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";
import { rollupDaily } from "../../src/usage-daily/rollup";
import { test } from "../support/clickhouse-gate";
import { FIXTURE_HOME, recentDay } from "../support/recent-day";

for (const split of [false, true]) {
  test(`Claude answers count once through two forks ${split ? "across two days and machines" : "on one day"}`, async () => {
    const ch = await startLocalClickHouse({ prepare: applySchema });
    try {
      const first = recentDay(2), last = split ? recentDay(1) : first;
      const answer = (n: number, session_id: string, day: string) => ({
        harness: "claude", generation: "g", byte_offset: n * 100, content_hash: `h${n}`, line_bytes: 100,
        ts: `${day} 12:00:0${n}.000`, session_id, cwd: `${FIXTURE_HOME}/Gits/demo`, model: "claude-opus-5-5",
        type: "assistant", role: "assistant", message_id: `msg_${n}`, output_tokens: 2 ** n,
        raw: JSON.stringify({ entrypoint: "cli", sessionId: session_id, message: { id: `msg_${n}` } }),
      });
      const original = [0, 1, 2].map(n => answer(n, "root", first));
      const fork = [...original, answer(3, "fork", last), answer(4, "fork", last)];
      const child = [...fork, answer(5, "child", last)];
      const insert = (id: string, lines: typeof original, machine = "m1") =>
        ch.client.insert("session_events", lines.map(line => ({ ...line, machine, path: `/${id}.jsonl` })));
      const read = async () => (await rollupDaily(ch.client, { apply: false })).rows;
      const row = (day: string, machine: string, messages: number, output_tokens: number, paths = 1) => ({
        day, machine, harness: "claude", client: "claude-code", project: "demo", model: "claude-opus-5-5",
        sessions: paths, messages, input_tokens: 0, output_tokens, cache_read_tokens: 0,
        cache_creation_tokens: 0, reasoning_tokens: 0, source: "rollup" as const, source_paths: paths,
      });
      await insert("root", original);
      expect(await read()).toEqual([row(first, "m1", 3, 7)]);
      await insert("fork", fork);
      await insert("child", child, split ? "m4" : "m1");
      const rows = await read();
      expect(rows.reduce((sum, r) => sum + r.messages, 0)).toBe(6);
      expect(rows).toEqual(split
        ? [row(first, "m1", 3, 7), row(last, "m1", 2, 24), row(last, "m4", 1, 32)]
        : [row(first, "m1", 6, 63, 3)]);
    } finally {
      await ch.stop();
    }
  }, 40_000);
}
