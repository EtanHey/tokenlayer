import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

test("integration measurement rejects a raw-document skip and discovers nested files in both paths", () => {
  mkdirSync(".local", { recursive: true });
  const cwd = realpathSync(mkdtempSync(".local/measure-tree-"));
  const files = ["tests/archaeology/a.it.test.ts", "tests/integration/b.it.test.ts",
    "tests/new/nested/c.it.test.ts", "tests/raw-document/storage.it.test.ts"];
  for (const file of files) {
    mkdirSync(join(cwd, file, ".."), { recursive: true });
    writeFileSync(join(cwd, file), "");
  }
  const junit = join(cwd, "report.xml");
  writeFileSync(join(cwd, "bun"), `#!/usr/bin/env node
    if (JSON.stringify(process.argv.slice(3)) === '${JSON.stringify(files)}') console.log("7 pass");
  `, { mode: 0o755 });
  const measure = () => Bun.spawnSync(["node", join(process.cwd(), "ratchet/measure.mjs"), "integration"], {
    cwd, env: { ...process.env, PATH: `${cwd}:${process.env.PATH}`, RATCHET_UNIT_JUNIT: junit },
  });
  const passing = files.map(file => `<testcase file="${file}"/>`).join("");
  writeFileSync(junit, passing.replace(/\/>$/, "><skipped/></testcase>"));
  const skipped = measure();
  expect(skipped.stderr.toString()).toContain("integrations skipped: tests/raw-document/storage.it.test.ts");
  expect(skipped.exitCode).not.toBe(0);
  writeFileSync(junit, passing);
  expect(measure().stdout.toString().trim()).toBe("4");
  writeFileSync(junit, "");
  expect(measure().stdout.toString().trim()).toBe("7");
});

for (const format of ["plain", "coloured", "grouped"]) test("integration measurement rejects " + format + " archaeology skip", () => {
  mkdirSync(".local", { recursive: true });
  const dir = realpathSync(mkdtempSync(".local/measure-skip-")), bun = join(dir, "bun");
  const header = (format === "grouped" ? "::group::" : "") + "tests/archaeology/export.it.test.ts:";
  const skip = format === "coloured" ? "\x1b[33m1 skip\x1b[0m" : "1 skip";
  const output = [header, "(skip) export", "37 pass", skip, ""].join("\n");
  writeFileSync(bun, '#!/usr/bin/env node\nprocess.stderr.write(process.argv.some(p => p.startsWith("tests/archaeology")) ? ' + JSON.stringify(output) + ' : "37 pass\\n");\n');
  chmodSync(bun, 0o755);
  const result = Bun.spawnSync(["node", "ratchet/measure.mjs", "integration"], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain("integrations skipped: tests/archaeology/export.it.test.ts");
});

test("NIT-B integration measurement selects only .it.test.ts files", () => {
  mkdirSync(".local", { recursive: true });
  const dir = realpathSync(mkdtempSync(".local/measure-selection-")), bun = join(dir, "bun");
  writeFileSync(bun, '#!/usr/bin/env node\nconst files=process.argv.slice(3);process.stderr.write(files.length && files.every(p => p.endsWith(".it.test.ts")) ? "17 pass\\n" : "999 pass\\n");\n');
  chmodSync(bun, 0o755);
  const result = Bun.spawnSync(["node", "ratchet/measure.mjs", "integration"], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim()).toBe("17");
});
