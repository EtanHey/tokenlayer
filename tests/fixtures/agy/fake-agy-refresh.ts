// A stand-in for agy that answers with both pools and all four windows, for the Refresh usage tests.
// argv: <mode> <count file> <release file or empty> usage --json. Each start appends one line to the count file.
import { appendFileSync } from "node:fs";

const [mode, countFile, release] = process.argv.slice(2, -2);
if (process.argv.slice(-2).join(" ") !== "usage --json" || process.stdin.isTTY) process.exit(9);
appendFileSync(countFile!, `${process.pid}\n`);

const reset = (hours: number) => new Date(Math.ceil(Date.now() / 60_000) * 60_000 + hours * 3_600_000).toISOString();
const bucket = (id: string, window: string, fraction: number, hours: number) =>
  ({ id, window, remaining_fraction: fraction, reset_time: reset(hours) });
const usage = { status: "SUCCESS", command: { name: "usage", data: { groups: [
  { name: "Gemini Models", buckets: [bucket("gemini-weekly", "weekly", 0.726, 100), bucket("gemini-5h", "5h", 0.41, 3)] },
  { name: "Claude and GPT Models", buckets: [bucket("3p-weekly", "weekly", 0.88, 130), bucket("3p-5h", "5h", 0.95, 4)] },
] } } };

if (release) {
  const until = performance.now() + 3000;
  while (!await Bun.file(release).exists()) {
    if (performance.now() >= until) process.exit(8);
    await Bun.sleep(5);
  }
}
if (mode === "exit") process.exit(7);
console.log(JSON.stringify(usage));
