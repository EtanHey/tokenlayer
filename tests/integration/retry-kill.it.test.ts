import { expect, test as bunTest } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readVendorsWithHistory, vendorCollector } from "../../src/dashboard/vendor-history";
import { readVendorSnapshot } from "../../src/dashboard/vendors";
import { shipEvents } from "../../src/fable/events";
import { vendorLiveSQL, vendorSQL } from "../../src/forecast/history";
import { readFinalCoverage } from "../../src/history-file-chunks/coverage";
import { describe } from "../../src/history-file-chunks/durable";
import { drainOnce } from "../../src/jev/drain";
import { unreconciledSQL } from "../../src/jev/unreconciled";
import { sha256Hex } from "../../src/lib/hash";
import { applySchema } from "../../src/lib/schema";
import { insertVendorBackfill, planVendorBackfill } from "../../src/lib/vendor-backfill";
import { RawClickHouse } from "../../src/raw-document/client";
import { RawDocumentStore } from "../../src/raw-document/storage";
import { envelope } from "../../src/usage/vendor-transfer";
import { test } from "../support/clickhouse-gate";
import { startKillableClickHouse } from "../support/killable-clickhouse";

type Server = Awaited<ReturnType<typeof startKillableClickHouse>>;

// As in insert-kill.it.test.ts, force the part rename to fail after 26.10 records the token.
// Keep merges stopped after restart so a background merge cannot hide a broken reader.
async function interrupt(server: Server, table: string, partition: string, write: () => Promise<unknown>) {
  await server.blockCommits(table, partition);
  await expect(write()).rejects.toThrow(table === "raw_documents" ? "ACK_UNKNOWN" : "clickhouse insert");
  await server.killAndRestart();
  await server.client.exec(`SYSTEM STOP MERGES tokenlayer.${table}`);
  return async () => Number(await server.client.exec(`SELECT count() FROM tokenlayer.${table}`));
}

test("Fable survives a killed insert and counts each event once after a lost reply", async () => {
  const server = await startKillableClickHouse(), ch = server.client;
  const dir = mkdtempSync(join(tmpdir(), "fable-kill-"));
  try {
    await applySchema(ch);
    const at = new Date().toISOString(), path = join(dir, "events.jsonl");
    const lines = ["start", "finish"].map(stage => JSON.stringify({ at, op: "switch", stage }));
    writeFileSync(path, lines.join("\n") + "\n");
    const write = () => shipEvents(ch, path);
    const count = await interrupt(server, "fable_switch_events", at.slice(0, 7).replace("-", ""), write);
    const ids = () => ch.queryJSON("SELECT DISTINCT event_id FROM tokenlayer.fable_switch_events ORDER BY event_id");
    const expected = lines.map(sha256Hex).sort().map(event_id => ({ event_id }));
    await expect(shipEvents({ async insert(...args) {
      await ch.insert(...args);
      throw Error("lost reply");
    } }, path)).rejects.toThrow("lost reply");
    expect(await count()).toBe(2);
    expect(await ids()).toEqual(expected);
    await write();
    expect(await count()).toBe(4);
    expect(await ids()).toEqual(expected);
    await write();
    expect(await count()).toBe(4);
  } finally { await server.stop(); rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

test("Jev retries before checkpointing and counts only the latest reconciliation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-kill-"));
  const server = await startKillableClickHouse(), ch = server.client;
  try {
    await applySchema(ch);
    const call = { ts: new Date(Date.now() - 3600000).toISOString(), site: "probe", model: "jev", reservation_id: "a1".repeat(16) };
    const held = JSON.stringify({ ...call, kind: "reservation", reserved_input_tokens: 64000, cost_usd: 2 });
    const ledger = join(dir, "usage.jsonl"), statePath = join(dir, "state");
    writeFileSync(ledger, held + "\n");
    const write = () => drainOnce({ roots: [dir], maxDepth: 0, machine: "fixture", statePath, clickhouse: ch });
    const count = await interrupt(server, "systemone_calls", "all", write);
    expect((await write()).inserted).toBe(1);
    expect((await write()).inserted).toBe(0);
    expect(await count()).toBe(1);
    const check = async (pending: number, cost: number, tokens: number | null) => {
      expect(Number(await ch.exec(unreconciledSQL()))).toBe(pending);
      expect(await ch.queryJSON("SELECT cost_usd, tokens FROM tokenlayer.v_provider_usage_compare WHERE provider='typesafe'"))
        .toEqual([{ cost_usd: cost, tokens }]);
    };
    await check(1, 2, null);
    rmSync(statePath);
    await write();
    expect(await count()).toBe(2);
    await check(1, 2, null);
    const settled = JSON.stringify({ ...call, kind: "reconciliation", input_tokens: 10, cost_usd: -1 });
    writeFileSync(ledger, held + "\n" + settled + "\n");
    await write();
    expect(await count()).toBe(3);
    await check(0, 1, 10);
  } finally { await server.stop(); rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

for (const writer of ["collector", "backfill"]) test(`vendor ${writer} stores a killed insert again, once, and readers ignore a second copy`, async () => {
  const server = await startKillableClickHouse(), ch = server.client;
  try {
    await ch.exec("CREATE DATABASE tokenlayer");
    for (const file of ["013_vendor_usage", "014_vendor_history_source"])
      await ch.exec(readFileSync(join(import.meta.dir, "../../schema", file + ".sql"), "utf8"));
    const now = Date.now(), at = now - 60000, observed_at = new Date(at).toISOString();
    const reading = { vendor: "codex" as const, window: "7d", pct: 12, observed_at, source: "fixture", rule: "test" };
    const snapshot = (pct: number) => JSON.stringify(envelope({ codex: { ...reading, pct, resets_at: null, stale: false } }, now));
    const read = (pct = 12) => readVendorSnapshot(async () => ({ mtimeMs: now, text: snapshot(pct) }), now);
    const stored = async () => Number(await ch.exec("SELECT count() FROM tokenlayer.vendor_usage"));
    let inserts = 0;
    const counted = { queryJSON: ch.queryJSON.bind(ch), insert: (...args: Parameters<typeof ch.insert>) => { inserts++; return ch.insert(...args); } };
    // An acknowledged inbox file is deleted for good, so record how many rows were stored at that moment.
    const storedAtAck: number[] = [];
    const poll = vendorCollector(counted, read, () => now, undefined, {
      inbox: async () => ({ snapshots: [snapshot(12)], ack: async () => { storedAtAck.push(await stored()); } }),
    });
    const write = writer === "collector" ? poll : () => insertVendorBackfill(counted, [reading]);
    await interrupt(server, "vendor_usage", observed_at.slice(0, 10).replaceAll("-", ""), write);
    expect(storedAtAck).toEqual([]);
    await write();
    expect({ stored: await stored(), storedAtAck }).toEqual({ stored: 1, storedAtAck: writer === "collector" ? [1] : [] });

    // The first poll stores nothing after the collector's own row, and replaces a backfilled one with a second copy.
    const copies = writer === "collector" ? 1 : 2;
    inserts = 0;
    await poll();
    expect({ inserts, stored: await stored() }).toEqual({ inserts: copies - 1, stored: copies });
    inserts = 0;
    for (let i = 0; i < 10; i++) await poll();
    expect(await insertVendorBackfill(counted, [reading])).toBe(0);
    expect({ inserts, stored: await stored() }).toEqual({ inserts: 0, stored: copies });

    const answers = async () => ({
      weekly: await ch.queryJSON(vendorSQL(now - 120000, now)),
      live: await ch.queryJSON(vendorLiveSQL(now - 120000, now)),
      backfill: await planVendorBackfill(ch, [reading]),
      api: await readVendorsWithHistory(ch, read, undefined, () => ({ scores: null, last: null }), () => now),
    });
    const one = await answers();
    const row = (pct: number) => [{ vendor: "codex", window: "7d", at, pct, reset: null }];
    expect(one).toMatchObject({ weekly: row(12), live: row(12), backfill: { accepted: [] },
      api: { vendors: { codex: { history: [{ pct: 12 }], history_coverage: [{ from_pct: 12 }] } } } });
    // Two collectors can both look before either stores: this one saw no key.
    const late = (pct: number) => vendorCollector({ queryJSON: async () => [], insert: ch.insert.bind(ch) }, () => read(pct), () => now)();
    await late(12);
    expect(await stored()).toBe(copies + 1);
    expect(await answers()).toEqual(one);
    // No version column: the copy inserted last wins.
    await late(42);
    expect(await stored()).toBe(copies + 2);
    expect(await answers()).toMatchObject({ weekly: row(42), live: row(42), backfill: { accepted: [] },
      api: { vendors: { codex: { history: [{ pct: 42 }], history_coverage: [{ from_pct: 42 }] } } } });
  } finally { await server.stop(); }
}, 60_000);

const fs = statfsSync(import.meta.dir);
const reserve = 15 * 1024 ** 3;
const room = Math.min(fs.bavail, fs.bfree) * fs.bsize > reserve + 3 * 1024 ** 3;
for (const transport of ["bounded", "legacy"]) (room ? test : bunTest.skip)(`raw ${transport} replay restores pinned coverage and rejects changed metadata`, async () => {
  const server = await startKillableClickHouse(reserve), ch = server.client;
  try {
    await ch.exec("CREATE DATABASE tokenlayer");
    await ch.exec(readFileSync(new URL("../../src/raw-document/schema.sql", import.meta.url), "utf8")
      .replace("{database:Identifier}", "tokenlayer"));
    const bounded = new RawClickHouse({ ...ch.config, requestTimeoutMs: 5000, maxRequestBytes: 65536, maxResponseBytes: 65536 });
    const store = new RawDocumentStore(transport === "bounded" ? bounded : ch, "streaming");
    const doc = { bytes: Buffer.from("raw"), originalBytes: 3, originalHash: sha256Hex("raw"), custodyMachine: "fixture",
      sourceLocator: "/fixture", format: "text", formatVersion: "1",
      acquisition: { method: "fixture", observedAt: new Date().toISOString(), receiptHash: "a".repeat(64) } };
    const put = () => store.put(doc);
    const coverage = () => readFinalCoverage(bounded, [describe(doc, -1, null)], async () => {});
    const count = await interrupt(server, "raw_documents", "all", put);
    expect((await put()).status).toBe("ACKNOWLEDGED");
    expect(await count()).toBe(1);
    const proof = await coverage();
    await put();
    expect(await count()).toBe(2);
    expect(await coverage()).toEqual(proof);
    // A valid changed document has a different key. Inject inconsistent metadata under the old key.
    await ch.exec("INSERT INTO tokenlayer.raw_documents SELECT * REPLACE('changed' AS origin_machine) FROM tokenlayer.raw_documents FINAL");
    expect(await count()).toBe(3);
    await expect(coverage()).rejects.toThrow("FINAL_COVERAGE_REFUSED");
  } finally { await server.stop(); }
}, 60_000);
