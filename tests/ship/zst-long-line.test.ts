import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClickHouse } from "../../src/lib/clickhouse";
import { shipOnce } from "../../src/ship/ship";
import { loadState } from "../../src/ship/state";

test("default packed batches acknowledge a 3 MiB prefix before a 62 MiB line", async () => {
  const scratch = join(import.meta.dir, "../../.local");
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "packed-"));
  try {
    const path = join(dir, "session.jsonl"), statePath = join(dir, "state");
    const mib = 1024 * 1024;
    const data = Buffer.alloc(65 * mib, 32);
    for (const end of [1, 2, 3, 65]) data.write("{}\n", end * mib - 3);
    writeFileSync(path + ".zst", Bun.zstdCompressSync(data));
    const client = new ClickHouse({ url: "http://fixture.invalid", user: "", password: "", database: "tokenlayer" });
    const batches: number[] = [];
    client.insert = async (_table, rows) => { batches.push(rows.length); };
    const result = await shipOnce({
      machine: "fixture", roots: [{ kind: "codex", dir }], statePath, clickhouse: client, rateBytesPerSec: 0,
      zstd: { spawn: file => Bun.spawn(["zstd", "-qdc", "--", file], { stdout: "pipe", stderr: "ignore", timeout: 20_000 }) },
    });
    expect(batches).toEqual([3, 1]);
    expect(result).toMatchObject({ lines: 4, bytes: data.length });
    expect(loadState(statePath).files[path].offset).toBe(data.length);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 20_000);
