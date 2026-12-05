// A non-interactive stand-in for agy, used by the real subprocess tests.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const [mode, ...args] = process.argv.slice(2, -2);
if (process.argv.slice(-2).join(" ") !== "usage --json" || process.stdin.isTTY) process.exit(9);

const usage = { status: "SUCCESS", command: { name: "usage", data: { groups: [{
  name: "Gemini Models",
  buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5 }],
}] } } };

switch (mode) {
  case "hang":
  case "linger":
  case "orphan": {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 500)"], { stdio: "inherit" });
    writeFileSync(args[0], String(child.pid));
    if (mode === "orphan") {
      await Bun.write(Bun.stdout, JSON.stringify(usage));
      process.exit(0);
    }
    // The installed CLI under launchd: the whole answer arrives, then the process stays up.
    if (mode === "linger") await Bun.write(Bun.stdout, JSON.stringify(usage, null, 2) + "\n");
    await new Promise<void>(resolve => child.once("exit", () => resolve()));
    break;
  }
  case "staged": {
    // args: pidFile, then pairs of <delay ms> <text>; a literal backslash-n in text is a newline. The process then stays up.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 500)"], { stdio: "inherit" });
    writeFileSync(args[0], String(child.pid));
    const json = JSON.stringify(usage);
    for (let i = 1; i + 1 < args.length; i += 2) {
      await Bun.sleep(Number(args[i]));
      // JSON is the whole answer; JSON_A and JSON_B are its two halves, to split it across chunks.
      const text = args[i + 1].replace("JSON_A", json.slice(0, 40)).replace("JSON_B", json.slice(40))
        .replace("JSON", json).replaceAll("\\n", "\n");
      // Write through the raw descriptor so each step reaches the reader as its own chunk.
      writeFileSync(1, text);
    }
    await new Promise<void>(resolve => child.once("exit", () => resolve()));
    break;
  }
  case "at-limit":
  case "oversize": {
    const json = JSON.stringify(usage);
    const bytes = mode === "at-limit" ? 256 * 1024 : 512 * 1024;
    await Bun.write(Bun.stdout, json.padEnd(bytes));
    break;
  }
  case "bad-json":
    console.log(JSON.stringify(usage).slice(0, -1));
    break;
  case "json-with-error":
    await Bun.write(Bun.stdout, JSON.stringify(usage));
    process.exit(7);
  case "exit":
    console.error("discard this diagnostic");
    process.exit(7);
  case "ok":
    console.log(JSON.stringify(usage));
    break;
  default:
    process.exit(9);
}
