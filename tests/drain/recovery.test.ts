import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { drainOnce } from "../../src/drain/drain";
import { Spool } from "../../src/drain/spool";
import { ClickHouse } from "../../src/lib/clickhouse";
import fixture from "../fixtures/usage-queue.json";

test("queue deadline covers a trickling body and the next pass can read a full page", async () => {
  const { options, close } = recovery(() => []);
  const page = Array(1000).fill(fixture[0]);
  let polls = 0, chunks = 0;
  const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    if (++polls > 1) return Response.json(page);
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from("[")); },
      async pull(controller) {
        await Bun.sleep(10);
        if (++chunks === 50) controller.close();
        else controller.enqueue(Buffer.from(" "));
      },
    }));
  } });
  options.hubUrl = String(hub.url);
  options.clickhouse.insert = async () => {};
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const clock = spyOn(AbortSignal, "timeout").mockImplementationOnce(() => timeout(150));
  try {
    await expect(drainOnce(options)).rejects.toMatchObject({ name: "TimeoutError" });
    expect(chunks).toBeGreaterThan(1);
    expect(clock.mock.calls).toEqual([[10_000]]);
    expect((await drainOnce({ ...options, maxPages: 1 })).inserted).toBe(1000);
    expect(polls).toBe(2);
  } finally {
    clock.mockRestore();
    hub.stop(true);
    close();
  }
});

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

test("a silent insert is aborted before polling and retried intact next pass", async () => {
  const reply = Promise.withResolvers<void>(), disconnected = Promise.withResolvers<void>();
  const replied = Promise.withResolvers<void>();
  const events: string[] = [];
  const { options, close } = recovery(() => { events.push("poll"); return []; });
  const attempts: { body: string; token: string | null; dedup: string | null }[] = [];
  const byToken = new Map<string | null, string>();
  const store = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
    const params = new URL(req.url).searchParams;
    const token = params.get("insert_deduplication_token"), body = await req.text();
    attempts.push({ body, token, dedup: params.get("deduplicate_insert") });
    byToken.set(token, body); // Only the double keys by token. Real replacement uses the row key.
    events.push("stored");
    if (attempts.length === 1) {
      req.signal.addEventListener("abort", () => disconnected.resolve());
      await reply.promise;
      events.push("late reply");
      replied.resolve();
    } else {
      await Bun.sleep(150);
    }
    return new Response("");
  } });
  options.clickhouse = new ClickHouse({ ...options.clickhouse.config, url: store.url.origin });
  const row = { execution_id: "retry" };
  const token = options.spool.append([row]);
  const saved = readFileSync(options.spool.file, "utf8");
  const errors: unknown[] = [];
  const first = drainOnce({ ...options, insertTimeoutMs: 300, onInsertError: err => errors.push(err) });
  const watchdog = setTimeout(() => { events.push("watchdog"); reply.resolve(); }, 900);
  try {
    const result = await first;
    expect(events).toEqual(["stored", "poll"]);
    expect(errors).toHaveLength(1);
    expect(result).toMatchObject({ inserted: 0, spooled: 1 });
    await disconnected.promise;
    clearTimeout(watchdog);
    reply.resolve();
    await replied.promise;
    expect(events.at(-1)).toBe("late reply");
    expect(result.inserted).toBe(0);
    expect(readFileSync(options.spool.file, "utf8")).toBe(saved);

    const retry = await drainOnce({ ...options, insertTimeoutMs: 300, spool: new Spool(options.spool.dir) });
    expect(retry).toMatchObject({ inserted: 1, spooled: 0 });
    const sent = { body: JSON.stringify(row) + "\n", token, dedup: "disable" };
    expect(attempts).toEqual([sent, sent]);
    expect(byToken.size).toBe(1);
  } finally {
    clearTimeout(watchdog);
    reply.resolve();
    store.stop(true);
    close();
  }
});

test("a late success after abort keeps the second batch and the newly polled row", async () => {
  const { options, close } = recovery(() => [{ timestamp: new Date(0).toISOString(), execution_id: "new" }]);
  const first = options.spool.append([{ id: 1 }]), second = options.spool.append([{ id: 2 }]);
  const sent: string[] = [], errors: unknown[] = [];
  const abort = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockImplementationOnce(() => new AbortController().signal)
    .mockImplementationOnce(() => abort.signal);
  try {
    options.clickhouse.insert = async (_, rows, token, signal) => {
      sent.push(token!);
      if (token === second) {
        expect(signal).toBe(abort.signal);
        abort.abort(); // Simulate a client resolving despite cancellation.
      }
    };
    const result = await drainOnce({ ...options, onInsertError: err => errors.push(err) });
    expect(timeout.mock.calls).toEqual([[45_000], [45_000], [10_000]]);
    expect(errors).toEqual([abort.signal.reason]);
    expect(sent).toEqual([first, second]);
    expect(result).toEqual({ inserted: 1, drained: 1, spooled: 2, rejected: 0 });
    const pending = new Spool(options.spool.dir).batches();
    expect(pending[0]).toEqual({ token: second, rows: [{ id: 2 }] });
    expect(pending[1].rows).toMatchObject([{ execution_id: "new" }]);
  } finally { timeout.mockRestore(); close(); }
});

test("the insert signal still cancels a stalled HTTP 200 response body", async () => {
  let started = false;
  const store = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    await req.text();
    return new Response(new ReadableStream({
      start(controller) {
        started = true;
        controller.enqueue(new TextEncoder().encode(" "));
        // No end of body, so this is not yet a confirmation.
      },
    }));
  } });
  const client = new ClickHouse({ database: "tokenlayer", url: store.url.origin, user: "", password: "" });
  const signal = AbortSignal.timeout(500);
  let expired = false;
  const watchdog = setTimeout(() => { expired = true; store.stop(true); }, 2_000);
  try {
    await expect(client.insert("proxy_usage", [{}], "test", signal)).rejects.toThrow();
    expect(started && signal.aborted).toBe(true);
    expect(expired).toBe(false);
  } finally {
    clearTimeout(watchdog);
    store.stop(true);
  }
});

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
