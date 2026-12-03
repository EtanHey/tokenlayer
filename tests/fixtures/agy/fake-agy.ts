// A stand-in for agy under a real pseudo-terminal. Modes: ok (idle footer, slash menu, then the recorded panel),
// hang (prints nothing, ignores input), no-menu (idle footer, never a slash menu), stubborn (ignores Esc and Ctrl-C),
// weekly-out (ok, with a used-up weekly limit), late-ready (ok, with an 18 s footer delay),
// silent-exit and escape-exit (exit before the footer).
// Every byte it receives is appended to the log file given as the second argument.
import { appendFileSync, readFileSync } from "node:fs";

// child (third argument: a pid file) is ok plus a child process that ignores HUP and TERM, like a stray sidecar.
import { spawn } from "node:child_process";

const [mode, log, pidFile] = process.argv.slice(2);
if (mode === "silent-exit") process.exit(7);
if (mode === "escape-exit") process.stdout.write("\x1b[2J\x1b[m", () => process.exit(8));
const panel = readFileSync(new URL(mode === "weekly-out" ? "./usage-panel-weekly-exhausted.raw" : "./usage-panel.raw", import.meta.url), "utf8");
if (process.stdin.isTTY) process.stdin.setRawMode(true);
if (mode === "stubborn") process.on("SIGTERM", () => {});
if (mode === "child") {
  const c = spawn("/bin/sh", ["-c", `trap '' HUP TERM; echo $$ > '${pidFile}'; while :; do sleep 1; done`], { stdio: "ignore" });
  c.unref();
}
const out = (s: string) => process.stdout.write(s);
if (["ok", "weekly-out", "no-menu", "stubborn", "child", "late-ready"].includes(mode)) {
  setTimeout(() => out("\x1b[38;5;109m? for shortcuts\x1b[m\r\n"), mode === "late-ready" ? 18_000 : 200);
}
let typed = "";
process.stdin.on("data", (d: Buffer) => {
  const s = d.toString("utf8");
  if (log) appendFileSync(log, s);
  if (mode === "hang") return;
  for (const ch of s) {
    if ((ch === "\x03" || ch === "\x1b") && mode !== "stubborn") { if (ch === "\x03") process.exit(0); typed = ""; continue; }
    if (ch === "\r") { if (typed === "/usage" && mode !== "no-menu") out(panel); typed = ""; continue; }
    typed += ch;
    if (mode !== "no-menu" && typed.startsWith("/")) out(`\x1b[38;5;111m${typed}\x1b[m  \x1b[38;5;146mView model quota usage\x1b[m\r\n`);
  }
});
setInterval(() => {}, 1000);
