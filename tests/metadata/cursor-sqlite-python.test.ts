import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const env = { PATH: process.env.PATH };
const version = spawnSync("python3", ["-V"], { env, encoding: "utf8", timeout: 5000 });
const minor = /^Python 3\.(\d+)/.exec(version.stdout ?? "")?.[1];
const tooOld = minor !== undefined && Number(minor) < 11;
const requirement = "Cursor SQLite tests require Python 3.11+ for unittest.enterContext";

test.skipIf(tooOld && process.env.CI === undefined)(requirement, () => {
  if (version.error) throw version.error;
  if (tooOld) throw new Error(`${requirement}, found ${version.stdout.trim()}`);
  const home = mkdtempSync(join(realpathSync(tmpdir()), "cursor-sqlite-"));
  try {
    const run = spawnSync("python3", ["-B", "-m", "unittest", "discover", "-p", "cursor_sqlite*_test.py"], {
      cwd: import.meta.dir,
      env: { ...env, HOME: home, TMPDIR: home },
      encoding: "utf8",
      timeout: 60_000,
    });
    if (run.error) throw run.error;
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toMatch(/^Ran 17 tests in \d+\.\d+s$/m);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 90_000);
