// A non-interactive stand-in for agy, used by the real subprocess tests.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const [mode, ...args] = process.argv.slice(2, -2);
if (process.argv.slice(-2).join(" ") !== "usage --json" || process.stdin.isTTY) process.exit(9);

switch (mode) {
  case "hang": {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 500)"], { stdio: "inherit" });
    writeFileSync(args[0], String(child.pid));
    await new Promise<void>(resolve => child.once("exit", () => resolve()));
    break;
  }
  case "oversize":
    Bun.write(Bun.stdout, new Uint8Array(512 * 1024));
    break;
  case "exit":
    console.error("discard this diagnostic");
    process.exit(7);
  case "ok":
    console.log(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{
      name: "Gemini Models",
      buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5 }],
    }] } } }));
    break;
  default:
    process.exit(9);
}
