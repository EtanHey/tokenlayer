import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { drainOnce } from "../../src/drain/drain";
import { Spool } from "../../src/drain/spool";
import { ClickHouse } from "../../src/lib/clickhouse";

function recovery(poll: () => unknown[]) {
  mkdirSync(".local", { recursive: true });
  const dir = mkdtempSync(join(".local", "drain-recovery-"));
  const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(poll()) });
  const options = {
    hubUrl: String(hub.url), mgmtKey: "test", hub: "test", spool: new Spool(dir),
    clickhouse: new ClickHouse({ database: "tokenlayer", url: "", user: "", password: "" }),
    nowMs: () => 0,
  };
  return { options, close() { hub.stop(true); rmSync(dir, { recursive: true }); } };
}

test("500 slow replays cannot expire the next queued request", async () => {
  let now = 0;
  const polls: number[] = [];
  const { options, close } = recovery(() => {
    polls.push(now);
    return polls.length === 1 && now < 300_000
      ? [{ timestamp: new Date(0).toISOString(), execution_id: "500" }] : [];
  });
  try {
    const ids = Array.from({ length: 501 }, (_, i) => String(i));
    const saved = ids.slice(0, 500).map(id => ({ token: id, rows: [{ execution_id: id }] }));
    writeFileSync(options.spool.file, saved.map(b => JSON.stringify(b) + "\n").join(""));
    const delivered: string[] = [];
    options.nowMs = () => now;
    options.clickhouse.insert = async (_, rows) => {
      now += 601;
      delivered.push((rows[0] as { execution_id: string }).execution_id);
    };
    const errors: unknown[] = [];
    for (let pass = 0; pass < 50; pass++) {
      const result = await drainOnce({ ...options, onInsertError: err => errors.push(err) });
      if (!pass) {
        expect(polls[0]).toBeLessThanOrEqual(15_000 + 601);
        expect(result.drained).toBe(1);
      }
      expect(result.spooled).toBe(501 - delivered.length);
      if (!result.spooled) break;
    }
    expect(polls.length).toBeGreaterThan(1);
    expect(delivered).toEqual(ids);
    expect(errors).toEqual([]);
  } finally { close(); }
});
