// A stand-in for agy under a real pseudo-terminal. Modes: ok (idle footer, slash menu, then the recorded panel),
// hang (prints nothing, ignores input), no-menu (idle footer, never a slash menu), stubborn (ignores Esc and Ctrl-C).
// Every byte it receives is appended to the log file given as the second argument.
import { appendFileSync, readFileSync } from "node:fs";

const [mode, log] = process.argv.slice(2);
const panel = readFileSync(new URL("./usage-panel.raw", import.meta.url), "utf8");
if (process.stdin.isTTY) process.stdin.setRawMode(true);
if (mode === "stubborn") process.on("SIGTERM", () => {});
const out = (s: string) => process.stdout.write(s);
if (mode === "ok" || mode === "no-menu" || mode === "stubborn") setTimeout(() => out("\x1b[38;5;109m? for shortcuts\x1b[m\r\n"), 200);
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
