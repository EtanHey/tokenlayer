import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

test("ratchet measurements and shell rows bypass a vite-plus bun shim", () => {
  mkdirSync(".local", { recursive: true });
  const cwd = mkdtempSync(resolve(".local/bun-path-"));
  try {
    writeFileSync(join(cwd, "vp"), "#!/bin/sh\nexit 42\n", { mode: 0o755 });
    symlinkSync("vp", join(cwd, "bun"));
    writeFileSync(join(cwd, "sample.test.ts"), "import { test } from 'bun:test'; test('sample', () => {});");
    const env = { ...process.env, PATH: [cwd, dirname(process.execPath), process.env.PATH].join(":"),
      RATCHET_UNIT_OUTPUT: "" };
    const measure = Bun.spawnSync(["node", resolve("ratchet/measure.mjs"), "unit"], { cwd, env });
    expect(measure.exitCode).toBe(0);
    expect(measure.stdout.toString().trim()).toBe("1");
    const script = `import { runRows } from ${JSON.stringify(resolve("ratchet/run-rows.mjs"))};
      console.log(runRows([{ id: "probe", runner: "ci", command: "bun --version", direction: "pass", timeout_s: 5 }], process.cwd()).probe);`;
    const row = Bun.spawnSync(["node", "--input-type=module", "-e", script], { cwd, env });
    expect(row.stdout.toString().trim()).toBe("true");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("under Bun the resolver uses the running executable", async () => {
  const { bunPath } = await import(resolve("ratchet/bun-path.mjs"));
  expect(bunPath()).toBe(process.execPath);
});

function runFixture(commands: string[], setup: (cwd: string) => void,
  path = 'join(process.argv[1], "early") + ":" + join(process.argv[1], "bin") + ":" + process.argv[1]') {
  mkdirSync(".local", { recursive: true });
  const cwd = mkdtempSync(resolve(".local/bun-row-"));
  try {
    mkdirSync(join(cwd, "bin"));
    symlinkSync("/bin/bash", join(cwd, "bash"));
    setup(cwd);
    const rows = commands.map((command, id) => ({ id: String(id), runner: "ci", command, direction: "pass", timeout_s: 5 }));
    const script = `import { runRows } from "./ratchet/run-rows.mjs";
      import { join } from "node:path";
      process.env.PATH = ${path};
      console.log(JSON.stringify(runRows(${JSON.stringify(rows)}, process.argv[1])));`;
    return Bun.spawnSync(["node", "--input-type=module", "-e", script, cwd]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("only the vp shim is available: Bun fails, suite counts skip and independent rows still run", () => {
  const run = runFixture(["bun test", "node ratchet/measure.mjs unit", "test -d bin"], cwd => {
    writeFileSync(join(cwd, "vp"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    symlinkSync("vp", join(cwd, "bun"));
  });
  expect(run.stderr.toString()).toContain("No executable Bun found on PATH outside the vite-plus shim");
  expect(run.exitCode).toBe(0);
  expect(JSON.parse(run.stdout.toString())).toEqual({ 0: null, 1: null, 2: true });
  expect(run.stderr.toString()).toContain("suite failed; no retry");
});

test("Bun is resolved once per run", () => {
  const run = runFixture(["bun --version", "bun --version"], cwd => {
    mkdirSync(join(cwd, "early"));
    writeFileSync(join(cwd, "bin/bun"), "#!/bin/sh\n/bin/ln -sf /usr/bin/false early/bun\n", { mode: 0o755 });
  });
  expect(run.exitCode).toBe(0);
  expect(JSON.parse(run.stdout.toString())).toEqual({ 0: true, 1: true });
});

test("relative PATH entries are skipped, so a measured tree cannot supply its own bun", () => {
  const run = runFixture(["bun --version"], cwd => {
    mkdirSync(join(cwd, "early"));
    symlinkSync("/usr/bin/false", join(cwd, "early/bun"));
    writeFileSync(join(cwd, "bin/bun"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }, '"early:" + join(process.argv[1], "bin") + ":" + process.argv[1]');
  expect(run.exitCode).toBe(0);
  expect(JSON.parse(run.stdout.toString())).toEqual({ 0: true });
});
