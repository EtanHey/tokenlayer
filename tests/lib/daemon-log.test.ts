import { afterEach, expect, test } from "bun:test";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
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

const child = `
  import { limitDaemonLog } from "./src/lib/daemon-log";
  import { writeOut, writeErr } from "./src/lib/egress";
  limitDaemonLog("ship", 4);
  writeOut("new");
`;
const read = (path: string) => readFileSync(path, "utf8");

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

test("both append descriptors write from zero after replacing the previous archive", () => {
  const log = fixture();
  writeFileSync(log + ".1", "older\n");
  const out = openSync(log, "a"), err = openSync(log, "a");
  try {
    writeSync(out, "out\n");
    writeSync(err, "err\n");
    expect(run(["-e", child + 'writeErr("warning");'], out, err).status).toBe(0);
    expect(read(log + ".1")).toBe("old\nout\nerr\n");
    expect(read(log)).toBe("new\nwarning\n");
  } finally { closeSync(out); closeSync(err); }
});

test("a partial copy is removed without changing either log", () => {
  const log = fixture();
  writeFileSync(log + ".1", "older\n");
  const fd = openSync(log, "a");
  try {
    const result = run(["-e", `
      import fs from "node:fs";
      import { limitDaemonLog } from "./src/lib/daemon-log";
      crypto.randomUUID = () => "partial";
      fs.copyFileSync = (_, temp) => {
        fs.writeFileSync(temp, "ol", { flag: "wx" });
        throw Object.assign(Error(), { code: "ENOSPC" });
      };
      limitDaemonLog("ship", 4);
    `], fd, "pipe");
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("Log rotation failed, file intact\n");
    expect(read(log)).toBe("old\n");
    expect(read(log + ".1")).toBe("older\n");
    expect(existsSync(log + ".partial")).toBe(false);
  } finally { closeSync(fd); }
});

test("a failed exclusive copy leaves both logs whole and warns once across retries", () => {
  const log = fixture();
  writeFileSync(log + ".1", "older\n");
  writeFileSync(log + ".busy", "another copy");
  const fd = openSync(log, "a");
  try {
    const result = run(["-e", `
      crypto.randomUUID = () => "busy";
      globalThis.setInterval = (check, ms) => {
        if (ms !== 600000) throw Error("wrong interval");
        check();
        return { unref() {} };
      };
      ${child}
    `], fd, "pipe");
    expect(result.status).toBe(0);
    expect(read(log + ".busy")).toBe("another copy");
    expect(result.stderr).toBe("Log rotation failed, file intact\n");
    expect(read(log)).toBe("old\nnew\n");
    expect(read(log + ".1")).toBe("older\n");
  } finally { closeSync(fd); }
});

test("pipe and unrelated append file do not rotate", () => {
  const log = fixture();
  expect(run(["-e", child], "pipe", "pipe").stdout).toBe("new\n");
  const other = log + ".other";
  writeFileSync(other, "else\n");
  const fd = openSync(other, "a");
  try {
    expect(run(["-e", child], fd, "pipe").status).toBe(0);
    expect(read(other)).toBe("else\nnew\n");
    expect(read(log)).toBe("old\n");
    expect(existsSync(log + ".1")).toBe(false);
  } finally { closeSync(fd); }
});

for (const stream of ["stdout", "stderr"]) {
  test(`non-append ${stream} on the log prevents truncation`, () => {
    const log = fixture();
    const plain = openSync(log, "r+"), append = openSync(log, "a");
    try {
      writeSync(plain, "old\n");
      const result = stream === "stdout" ? run(["-e", child], plain, append) : run(["-e", child], append, plain);
      expect(result.status).toBe(0);
      expect(read(log)).toBe("old\nnew\n");
      expect(existsSync(log + ".1")).toBe(false);
    } finally { closeSync(plain); closeSync(append); }
  });
}
