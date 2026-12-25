import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flockLock } from "../../src/lib/flock";
import { heldStore, program } from "../support/held-store";

let home: string, config: string, logs: string, store: ReturnType<typeof heldStore>, release: () => void;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "one-backfill-")); config = join(home, ".config/tokenlayer"); logs = join(home, "Library/Logs/tokenlayer");
  mkdirSync(config, { recursive: true }); mkdirSync(logs, { recursive: true });
  for (const name of ["backfill.log", "backfill.err.log"]) writeFileSync(join(logs, name), "the running backfill's log\n");
  store = heldStore("session_events");
  release = flockLock(join(config, "backfill-state.json.lock"))!; // The running backfill.
});
afterEach(() => { release(); store.stop(); rmSync(home, { recursive: true, force: true }); });

for (const [name, path, args] of [
  ["setup.sh backfill", "scripts/deploy/deploy.ts", ["backfill"]],
  ["backfill.ts by hand", "scripts/deploy/backfill.ts", ["--since", new Date().toISOString(), "--rate-mb", "2"]],
] as const) test(`${name}: a second one is refused on the terminal and leaves the first one's log`, async () => {
  const second = await program(path, { HOME: home, CLICKHOUSE_URL: store.url }, [...args]).ended;
  expect({ code: second.code, err: second.err }).toEqual({ code: 1,
    err: `tokenlayer-backfill: ${join(config, "backfill-state.json")} is in use by another process (its pid is in backfill-state.json.lock). Nothing was changed. Let that backfill end first.\n` });
  for (const log of ["backfill.log", "backfill.err.log"]) expect(readFileSync(join(logs, log), "utf8")).toBe("the running backfill's log\n");
  expect(readdirSync(config)).toEqual(["backfill-state.json.lock"]);
  expect(store.requests()).toBe(0);
}, 10_000);
