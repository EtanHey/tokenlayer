import { expect } from "bun:test";
import { startLocalClickHouse } from "../../src/lib/local-clickhouse";
import { applySchema } from "../../src/lib/schema";
import { buildRollupSQL, rollupDaily } from "../../src/usage-daily/rollup";
import { test } from "../support/clickhouse-gate";
import { FIXTURE_HOME, recentDay } from "../support/recent-day";

test("a 20,000-line Claude fork fits the full rollup limits", async () => {
  const ch = await startLocalClickHouse({ prepare: applySchema });
  try {
    await ch.client.exec(`INSERT INTO tokenlayer.session_events
      (machine, harness, path, generation, byte_offset, content_hash, ts, type, message_id, output_tokens, raw)
      SELECT 'm1', 't3', '/fork.jsonl', 'g', number * 100, hex(SHA256(toString(number))), now() - INTERVAL 1 DAY,
             'assistant', toString(number), 7, if(number < 19999, '{"entrypoint":"t3-code","forkedFrom":"root"}', '{}')
      FROM numbers(20000)`);
    const rows = await ch.client.queryJSON<{ messages: number }>(buildRollupSQL());
    expect(Number(rows[0]!.messages)).toBe(1);
  } finally {
    await ch.stop();
  }
}, 75_000);

for (const split of [false, true]) {
  test(`Claude answers count once through two forks ${split ? "across two days and machines" : "on one day"}`, async () => {
    const ch = await startLocalClickHouse({ prepare: applySchema });
    try {
      const first = recentDay(2), last = split ? recentDay(1) : first;
      const answer = (n: number, session_id: string, day: string) => ({
        harness: "claude", generation: "g", byte_offset: n * 100, content_hash: `h${n}`, line_bytes: 100,
        ts: `${day} 12:00:0${n}.000`, session_id, cwd: `${FIXTURE_HOME}/Gits/demo`, model: "claude-opus-5-5",
        type: "assistant", role: "assistant", message_id: `msg_${n}`, output_tokens: 2 ** n,
        raw: JSON.stringify({ entrypoint: "cli", sessionId: session_id,
          message: { id: `msg_${n}`, content: "mentions forkedFrom", forkedFrom: "nested" } }),
      });
      const original = [0, 1, 2].map(n => answer(n, "root", first));
      // Claude rewrites the session ID and marks each copied line at the top level.
      const copies = (lines: typeof original, id: string) => lines.map(line => ({
        ...line, session_id: id, content_hash: id + line.content_hash,
        raw: JSON.stringify({ ...JSON.parse(line.raw), sessionId: id, forkedFrom: line.session_id }),
      }));
      const fork = [...copies(original, "fork"), answer(3, "fork", last), answer(4, "fork", last)];
      const child = [...copies(fork, "child"), { ...answer(5, "child", last), cwd: "", model: "", session_id: "" }];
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
      // Known limit: an unmarked repeat in a separate file still earns credit.
      await insert("unmarked", [original[0]!]);
      expect((await read()).reduce((sum, r) => sum + r.messages, 0)).toBe(7);
    } finally {
      await ch.stop();
    }
  }, 40_000);
}
