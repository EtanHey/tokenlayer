import { afterEach, expect, test } from "bun:test";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

let home: string;
function fixture() {
  mkdirSync(".local", { recursive: true });
  home = mkdtempSync(resolve(".local/log-"));
  const dir = home + "/Library/Logs/tokenlayer";
  mkdirSync(dir, { recursive: true });
  const log = dir + "/ship.log";
  writeFileSync(log, "old\n");
  return log;
}
afterEach(() => rmSync(home, { recursive: true }));

function run(args: string[], stdout: number | "pipe", stderr: number | "pipe") {
  return spawnSync(process.execPath, args, {
    env: { HOME: home, TOKENLAYER_ENV_FILES: home + "/missing" },
    stdio: ["ignore", stdout, stderr], encoding: "utf8",
  });
}

test("ship rotates at startup before logging a configuration error", () => {
  const log = fixture();
  const limit = 20 * 1024 * 1024;
  truncateSync(log, limit);
  const fd = openSync(log, "a");
  try {
    expect(run(["src/ship/main.ts", "--backfill"], fd, fd).status).toBe(2);
    const before = statSync(log).size;
    expect(before).toBeGreaterThan(limit);
    expect(run(["src/ship/main.ts"], fd, fd).status).toBe(2);
    expect(statSync(log).size).toBeLessThan(limit);
    expect(statSync(log + ".1").size).toBe(before);
  } finally { closeSync(fd); }
});
