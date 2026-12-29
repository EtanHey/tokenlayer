import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { SHIP_SETTING_LINE, SHIPPER_PROBE, shipperProblem } from "../../src/lib/shipper-ready";

test("a shipper must restart after current moves to a release with an older client file", () => {
  mkdirSync(".local", { recursive: true });
  const root = mkdtempSync(".local/shipper-pin-");
  try {
    const client = `${root}/next/src/lib/clickhouse.ts`;
    mkdirSync(`${root}/next/src/lib`, { recursive: true });
    writeFileSync(client, SHIP_SETTING_LINE);
    const built = Math.floor(Date.now() / 1000) - 300;
    utimesSync(client, built, built);
    utimesSync(`${root}/next`, built, built);

    mkdirSync(`${root}/previous`);
    symlinkSync("previous", `${root}/current`);
    symlinkSync("next", `${root}/pending`);
    renameSync(`${root}/pending`, `${root}/current`);
    const pinned = Math.floor(lstatSync(`${root}/current`).mtimeMs / 1000);

    // Run the production shell. Only the job and clock are invented. GNU stat
    // in Linux CI spells the Mac's non-following mtime query differently.
    const script = `
      id() { echo 501; }
      launchctl() { printf 'working directory = %s/current\\npid = %s\\n' "$PWD" "$job"; }
      ps() { echo "$elapsed"; }
      date() { echo "$clock"; }
      ${process.platform === "linux" ? 'stat() { [ "$1" = -f ] && [ "$2" = %m ] && command stat -c %Y "$3"; }' : ""}
      ${SHIPPER_PROBE}`;
    const problem = (job: string, elapsed: string) => {
      const { status, stdout, stderr } = spawnSync("/bin/sh", ["-c", script], {
        cwd: root, encoding: "utf8", env: { PATH: "/usr/bin:/bin", job, elapsed, clock: String(pinned + 60) },
      });
      return shipperProblem("fixture", { exitCode: status, stdout, stderr });
    };
    expect(problem("42", "02:00")).toMatch(/restart it/); // started a minute before the flip
    expect(problem("43", "01:00")).toMatch(/restart it/); // same second is ambiguous
    expect(problem("44", "00:30")).toBeUndefined();
    expect(problem("", "")).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
