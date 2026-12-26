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

test("slow recovery keeps the unconfirmed suffix across outages, lost replies and restarts", async () => {
  let now = 0, lastPoll = 0, longest = 0;
  let failed = false;
  const gaps: { elapsed: number; longest: number }[] = [];
  const { options, close } = recovery(() => {
    gaps.push({ elapsed: now - lastPoll, longest });
    lastPoll = now;
    longest = 0;
    failed = false;
    return [];
  });
  options.nowMs = () => now;
  try {
    for (let seed = 1; seed <= 100; seed++) {
      let state = seed;
      const draw = (n: number) => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % n;
      };
      const saved = Array.from({ length: 8 + draw(8) }, (_, id) => ({
        token: String(id), rows: [{ seed, id }, { id, extra: true }],
      }));
      writeFileSync(options.spool.file, saved.map(b => JSON.stringify(b) + "\n").join(""));
      const lostAt = draw(saved.length);
      let acked = 0, lost = false;
      const stored = new Set<string>();
      const outage = Error("offline"), lostReply = Error("reply lost");
      for (let pass = 0; pass < 20 && acked < saved.length; pass++) {
        const start = now;
        failed = false;
        const errors: unknown[] = [];
        options.clickhouse.insert = async (_, rows, token) => {
          expect(failed).toBe(false);
          expect(now - Math.max(start, lastPoll)).toBeLessThan(15_000);
          const batch = saved[acked];
          expect({ rows, token }).toEqual(batch);
          expect(options.spool.batches()).toContainEqual(batch);
          const delay = 1 + draw(15_000);
          now += delay;
          longest = Math.max(longest, delay);
          if (pass === 0 || (pass < 4 && draw(5) === 0)) throw outage;
          stored.add(batch.token);
          if (!lost && acked === lostAt) {
            lost = true;
            throw lostReply;
          }
          acked++;
        };
        const result = await drainOnce({ ...options, onInsertError(err) {
          if (err !== outage && err !== lostReply) throw err;
          failed = true;
          errors.push(err);
        } });
        if (!pass) expect(errors).toEqual([outage, outage]);
        options.spool = new Spool(options.spool.dir);
        expect(options.spool.batches()).toEqual(saved.slice(acked));
        expect(result.spooled).toBe(2 * (saved.length - acked));
        now = Math.max(now, start + 15_000);
      }
      expect(lost).toBe(true);
      expect(acked).toBe(saved.length);
      expect([...stored]).toEqual(saved.map(b => b.token));
    }
    // Two 15 s windows can straddle a pass boundary. Allow one extra interval
    // for the first overrun (sends here take <= 15 s), then one in-flight send.
    expect(gaps.length).toBeGreaterThanOrEqual(100);
    for (const gap of gaps) expect(gap.elapsed).toBeLessThanOrEqual(45_000 + gap.longest);
  } finally { close(); }
});
