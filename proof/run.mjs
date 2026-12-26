import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const read = path => readFileSync(path, "utf8");
const work = "./.local/variants";
mkdirSync(work, { recursive: true });
const copy = (name, source) => {
  const path = work + "/" + name;
  writeFileSync(path, source);
  return path;
};
function change(source, from, to) {
  if (source.split(from).length !== 2) throw Error("expected exactly one occurrence of " + from);
  return source.replace(from, () => to);
}
const folders = "tests/integration/session-folders.it.test.ts";
const handover = "tests/archaeology/local-clickhouse.it.test.ts";
const pool = read("src/lib/local-clickhouse.ts");
const mutant = change(pool, "await answers(local.client.config.url, taken.proc) && !taken.cancelled", "!taken.cancelled");
copy("no-probe.ts", mutant.replaceAll('from "./', 'from "../../src/lib/'));

const monday = copy("monday.test.ts", change(read(folders), "/api/overview?spend=30d", "/api/overview")
  .replaceAll('"../support/', '"../../tests/support/').replaceAll('"../fable/', '"../../tests/fable/'));
function force(name, source, removeProbe) {
  const test = source.replaceAll('"../support/', '"../../tests/support/');
  return copy(name + ".test.ts", 'import "../../proof/force.mjs";\n' +
    (removeProbe ? change(test, '"../../src/lib/local-clickhouse"', '"./no-probe"') : test));
}
const before = force("before", read("proof/before.ts"), true);
const after = force("after", read(handover), true);
const control = force("control", read(handover), false);

const fill = "the first fill waits", spare = "a pre-warmed server that no longer answers";
let passed = 0;
function check(name, file, title, expected, assertion = "") {
  const result = Bun.spawnSync([process.execPath, "test", file, "-t", title], {
    env: { ...process.env, TOKENLAYER_CH_PREWARM: "0", NO_COLOR: "1" },
    stdout: "pipe", stderr: "pipe",
  });
  const log = Bun.stripANSI(result.stdout.toString() + "\n" + result.stderr.toString());
  const code = result.exitCode;
  const counts = expected === 0 ? /\b1 pass\b/.test(log) && /\b0 fail\b/.test(log)
    : /\b1 fail\b/.test(log) && log.includes(assertion);
  const forced = title !== spare || (log.includes("LOST_SPARE_PORT") && log.includes("REAL_SPARE") &&
    log.includes("REAL_REPLACEMENT") === (name === "control"));
  const zero = name !== "monday" || /Received:\s+0\b/.test(log);
  const ok = code === expected && counts && forced && zero;
  if (ok) passed++;
  const diagnostic = log.split("\n").find(line => line.includes("error:"))?.trim() ?? "";
  const observed = assertion && log.includes(assertion) ? assertion : diagnostic;
  const color = n => n === 0 ? "green" : "red";
  console.log([name, "expected " + color(expected) + " " + expected, "got " + color(code) + " " + code,
    (observed || "no failing assertion") + (name === "monday" && zero ? " received 0" : ""), ok ? "MATCH" : "MISMATCH"].join(" | "));
  if (!ok) console.error(log.slice(-3500));
}
check("monday", monday, fill, 1, "expect((await page()).total).toBeGreaterThan(0)");
check("before", before, spare, 0);
check("after", after, spare, 1, "expect(ch.client).not.toBe(client)");
check("control", control, spare, 0);
check("span", "./" + folders, fill, 0);
console.log("TOTAL | " + passed + " matched | " + (5 - passed) + " mismatched | 5 cases");
if (passed !== 5) process.exitCode = 1;
