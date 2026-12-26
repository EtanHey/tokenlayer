import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../../src/lib/hash";
import { newFileState } from "../../src/ship/parse";
import { shipOnce, type ShipOptions } from "../../src/ship/ship";
import { loadState, saveState, type ShipState } from "../../src/ship/state";

// Count application writes (including every replacement), independent of filesystem caching.
async function measure(changed: number) {
  fs.mkdirSync(".local", { recursive: true });
  const dir = fs.mkdtempSync(join(process.cwd(), ".local/bytes-"));
  const statePath = join(dir, "progress");
  const journal = statePath + ".generations";
  const line = '{"type":"session_meta","payload":{"originator":"cli"}}\n';
  const fingerprint = sha256Hex(line);
  const state: ShipState = { version: 3, files: {} };
  const time = Date.now();
  for (let i = 0; i < 20_000; i++) {
    state.files[join(dir, i + ".jsonl")] = {
      inode: i, identity: sha256Hex("identity" + i).slice(0, 16), birthtimeMs: time + .25,
      mtimeMs: time + .25, ctimeMs: time + .25, offset: line.length, fingerprint,
      generation: sha256Hex("generation" + i).slice(0, 16), harnessDecided: true,
      parser: newFileState("codex", "codex", time),
    };
  }
  saveState(statePath, state);
  saveState(journal, state);
  for (let i = 0; i < changed; i++) fs.writeFileSync(join(dir, (20000 + i) + ".jsonl"), line);
  let inserts = 0;
  const clickhouse = { async insert(_table: string, _rows: readonly unknown[]) { inserts++; } } as ShipOptions["clickhouse"];
  const writes = spyOn(fs, "writeFileSync"), syncs = spyOn(fs, "fsyncSync");
  try {
    const start = process.cpuUsage();
    await shipOnce({ machine: "bench", cache: {}, fileFailureBackoff: true, statePath, clickhouse,
      roots: [{ kind: "codex", dir }], saveEveryMs: Infinity });
    const { user, system } = process.cpuUsage(start);
    const bytes = writes.mock.calls.reduce((n, [, data]) => n + Buffer.byteLength(data), 0);
    const progress = fs.statSync(statePath).size;
    console.log({ changed, bytes, progress, fsyncs: syncs.mock.calls.length, cpuMs: (user + system) / 1000 });
    expect(inserts).toBe(changed);
    expect(bytes).toBeGreaterThan(progress);
    if (changed === 30) {
      const snapshot = sha256Hex(fs.readFileSync(journal, "utf8"));
      const records = Object.entries(state.files).map(([path, cp]) => JSON.stringify({ path, checkpoint: { ...cp, generation: "a".repeat(16) }, snapshot }) + "\n");
      let size = 0;
      const full = records.filter(line => (size += Buffer.byteLength(line)) <= 1024 * 1024).join("");
      fs.writeFileSync(journal + ".log", full, { mode: 0o600 });
      const clock = performance.now();
      const loaded = loadState(journal);
      console.log({ logBytes: Buffer.byteLength(full), loadMs: performance.now() - clock });
      expect(Object.keys(loaded.files)).toHaveLength(20000);
      expect(loaded.files[join(dir, "0.jsonl")].generation).toBe("a".repeat(16));
    }
    return { bytes, progress };
  } finally {
    syncs.mockRestore();
    writes.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("four reservations write only their checkpoints plus one progress snapshot", async () => {
  const { bytes, progress } = await measure(4);
  expect(bytes).toBeLessThan(progress + 4096);
}, 15_000);

if (process.env.SHIP_BENCH === "1") {
  test("measure busy passes", async () => {
    for (const changed of [1, 10, 30]) await measure(changed);
  }, 60_000);
}
