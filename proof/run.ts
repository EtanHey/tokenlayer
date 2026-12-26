// Throwaway proof. The tests on the code as it is (green), then on one broken copy after the other, and on the code before the
// fixes (red). One line per case; ends 0 only when every case came out as expected.
import { readFileSync, writeFileSync } from "node:fs";
const root = process.cwd();
const dir = `${root}/.local/mut`;
const S = "src/usage-daily/shares.ts";
const R = "src/usage-daily/rollup.ts";
type Mutant = [name: string, file: string, from: string, to: string, tests: string];
const all: Mutant[] = [
  ["statement length not bounded", S, "Buffer.byteLength(statement(batch)) <= maxText", "true", "long names"],
  ["row limit of a batch off", S, "const BATCH_ROWS = 250_000", "const BATCH_ROWS = 1e12", "long names"],
  ["rows that came and went: signature kept", S, "delete partitions[id];", "{}", "rows that land"],
  ["rows that came and went: signature kept (random)", S, "delete partitions[id];", "{}", "random events"],
  ["checksum without counters", S, "`ifNull(e.${c}, toUInt64(0))`", "`toUInt64(0)`", "corrected in place"],
  ["checksum without message id", S, "e.message_id, e.token_total,", "e.token_total,", "corrected in place"],
  ["checksum without token total", S, "e.message_id, e.token_total,", "e.message_id,", "corrected in place"],
  ["checksum without type", S, "e.type, e.role,", "e.role,", "corrected in place"],
  ["checksum without role", S, "e.type, e.role,", "e.type,", "corrected in place"],
  ["checksum without model", S, "ifNull(e.model, ''),", "", "corrected in place"],
  ["no fallback", R, "    return { ...(await o.computeFull())!, read: { ...NOT_KEPT, fault } };", "    throw err;", "killed at any|long names"],
  ["disturbed rows count as agreed", R, "b.get(k) !== a.get(k) && b.get(k) !== c.get(k)", "b.get(k) !== a.get(k) && a.get(k) === c.get(k)", "daily comparison"],
  ["disturbed rows count as wrong", R, "moved.size === 0 || ((a.has(k) || c.has(k)) && !touched.has(k))", "true", "daily comparison"],
  ["failed check comes back every run", R, "if (due) first.state.triedAt = new Date().toISOString();", "", "daily comparison"],
  ["signatures kept from after the reads", S, "partitions, paths };\n  return", "partitions: await readSignatures(ch), paths };\n  return", "rows that land"],
  ["vanished partitions ignored", S, "if (unchanged(id)) seen[id] = s;", "if (unchanged(id) || !(id in before)) seen[id] = s;", "reads only the files"],
  ["new partitions ignored", S, "same &&= old?.seen[id] !== undefined;", "void id;", "reads only the files|rows that land"],
  ["window start not compared", S, " && stored.sinceDay <= sinceDay", "", "damaged"],
  ["checksum only a count", S, "toString(sum(cityHash64(", "toString(count() + 0 * sum(cityHash64(", "reads only the files|corrected"],
  ["sessions added up", S, "sessions: g.sessions.size", "sessions: g.sessions.size + g.paths - 1", "random events"],
  ["only the newest partition read", S, "sharesSQL(batch, [...new Set(batch.flatMap((p) => Object.keys(p.seen)))].sort(), sinceDay)", "sharesSQL(batch, [...new Set(batch.flatMap((p) => Object.keys(p.seen)))].sort().slice(-1), sinceDay)", "reads only the files"],
  ["exchanged table not noticed", S, "israelDay(0)), row.id]", "israelDay(0)), row.id.slice(37)]", "damaged"],
];
const sh = async (cmd: string[], cwd = root) => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, TOKENLAYER_CH_PREWARM: "0" } });
  const text = (await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])).join("\n");
  return { code: await p.exited, text };
};
let right = 0;
let wrong = 0;
const run = async (name: string, tests: string, expected: "red" | "green" = "red") => {
  const r = await sh(["bun", "test", "tests/integration/usage-daily-shares.it.test.ts", "-t", tests], dir);
  const failed = [...r.text.matchAll(/^\(fail\) (.{0,60})/gm)].map((m) => m[1]);
  const passed = Number(r.text.match(/^ *(\d+) pass$/m)?.[1] ?? 0);
  const got = passed + failed.length === 0 ? "no tests ran" : r.code === 0 ? "green" : failed.length ? "red" : `exit ${r.code} without a failed test`;
  if (got === expected) right++;
  else wrong++;
  const why = r.text.match(/^(Expected|Received|\+ |- |error: ).*$/gm)?.slice(0, 4).join(" | ").slice(0, 240) ?? "";
  console.log(`CASE ${got === expected ? "ok   " : "WRONG"} | ${name} | expected ${expected} | came ${got} | ${passed} pass, ${failed.length} fail | ${why}`);
};
await sh(["mkdir", "-p", dir]);
await sh(["rsync", "-a", "--exclude", ".local", "--exclude", "proof", "--exclude", ".git", "--exclude", "node_modules", `${root}/`, dir]);
await sh(["ln", "-sfn", `${root}/node_modules`, `${dir}/node_modules`]);
await run("the code as it is, whole file", ".", "green");
for (const [name, file, from, to, tests] of all) {
  const good = readFileSync(`${root}/${file}`, "utf8");
  if (good.split(from).length !== 2) { wrong++; console.log(`CASE WRONG | ${name} | not applied: found ${good.split(from).length - 1} times`); continue; }
  writeFileSync(`${dir}/${file}`, good.replace(from, () => to));
  await run(name, tests);
  writeFileSync(`${dir}/${file}`, good);
}
{
  for (const file of [S, R]) writeFileSync(`${dir}/${file}`, readFileSync(`${root}/proof/${file.split("/").at(-1)}.1e44f7b.txt`, "utf8"));
  for (const tests of ["rows that land", "corrected in place", "long names", "daily comparison"]) await run(`old code, "${tests}"`, tests);
}
console.log(`CASES ${right + wrong}: ${right} as expected, ${wrong} not`);
process.exit(wrong ? 1 : 0);
