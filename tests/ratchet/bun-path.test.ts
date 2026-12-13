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
