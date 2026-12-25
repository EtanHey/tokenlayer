import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drainOnce } from "../../src/jev/drain";
import { TOO_BIG, underFileLimit } from "../support/file-limit";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "jev-short-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a save that does not fit fails the run, and the next run sends the same rows with the same token", async () => {
  const roots = join(dir, "roots"), statePath = join(dir, "state.json"); mkdirSync(roots);
  copyFileSync(join(import.meta.dir, "../fixtures/jev/e8-state-live.usage.jsonl"), join(roots, "usage.jsonl"));
  const old = JSON.stringify({ version: 1, rows: { old: "x".repeat(TOO_BIG) } });
  writeFileSync(statePath, old);
  const cut = await underFileLimit<{ error: string; tokens: string[] }>(`import { drainOnce } from "./src/jev/drain"; const tokens = [];
    const error = await attempt(() => drainOnce({ machine: "m4", roots: [args[0]], maxDepth: 1, statePath: args[1],
      clickhouse: { insert: async (table, rows, token) => { tokens.push(token); } } }));
    done({ error: error ?? "", tokens });`, roots, statePath);
  expect(cut.error).toBe("EFBIG"); expect(cut.tokens).toHaveLength(1);
  expect(readFileSync(statePath, "utf8") === old).toBe(true);
  expect(readdirSync(dir).sort()).toEqual(["roots", "state.json"]);
  const again: (string | undefined)[] = [];
  await drainOnce({ machine: "m4", roots: [roots], maxDepth: 1, statePath, clickhouse: { insert: async (_table, _rows, token) => { again.push(token); } } });
  expect(again).toEqual(cut.tokens);
});
