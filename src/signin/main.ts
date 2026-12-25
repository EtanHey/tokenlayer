// scripts/signin [email or short ID]. On the M4 it runs the same command on the M1, where the hub is.
import { spawn } from "node:child_process";
import { hubTarget } from "../hubupdate/target";
import { installErrorHandlers, relaySignin, SIGNIN, writeSignin, writeSigninLink } from "../lib/egress";
import { loadEnvFiles } from "../lib/env";
import { list, PORT, signin, TIMES, wellFormed } from "./signin";

/** `m1` is the ssh name the M4 already uses for the hub's Mac. `-L` brings the last page, which opens on the M4, to the M1. */
export const remoteCommand = (names: string[]) => ["/usr/bin/ssh", "-t", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5",
  ...(names.length ? ["-L", PORT + ":127.0.0.1:" + PORT] : []), "m1", [SIGNIN, "--from-m4", ...names].join(" ")];

/** Shows the M1's screen here and opens its Claude link in this Mac's browser, once. */
export async function runRemote(argv: string[], open: (url: string) => void, relay: (bytes: Uint8Array) => void = relaySignin) {
  const ssh = Bun.spawn(argv, { stdin: "inherit", stdout: "pipe", stderr: "inherit" });
  const decoder = new TextDecoder();
  let seen = "", opened = false;
  for await (const bytes of ssh.stdout) {
    relay(bytes);
    if (opened) continue;
    seen += decoder.decode(bytes, { stream: true });
    const link = /^(https:\/\/claude\.(?:ai|com)\/\S+)\r?\n/m.exec(seen)?.[1];
    if (link) { opened = true; open(link); }
  }
  return ssh.exited;
}

const openPage = (url: string) => { spawn("/usr/bin/open", [url], { stdio: "ignore" }).on("error", () => {}); };

async function main(args: string[]) {
  const flags = args.filter(a => a.startsWith("-")), names = args.filter(a => !a.startsWith("-"));
  // For trials only: a stand-in hub on this Mac, by port. It gets no real key and no browser opens.
  const trial = flags.map(f => /^--trial-port=(\d{2,5})$/.exec(f)?.[1]).find(Boolean);
  const fromM4 = flags.includes("--from-m4");
  if (names.length > 1 || flags.length > 1 || (flags.length && !trial && !fromM4) || !names.every(wellFormed)) {
    writeSignin("Usage: " + SIGNIN + " [the account's email, or its short ID]");
    return 2;
  }
  const target = hubTarget();
  if (!trial && !fromM4 && loadEnvFiles(["~/.config/tokenlayer/ship.env"], {}).TOKENLAYER_MACHINE === "m4") {
    const code = await runRemote(remoteCommand(names), openPage);
    if (code === 255) writeSignin("\nThe connection to the M1 failed or dropped. Check that the M1 is on and that Tailscale is connected on this Mac.\nThen run the same command again.\n");
    return code;
  }
  const key = trial ? "trial" : loadEnvFiles([target.envFile], {})[target.mgmtKeyVar];
  if (!key) { writeSignin("This Mac has no management key for the hub, so it cannot sign an account in."); return 1; }
  const hub = { base: trial ? "http://127.0.0.1:" + trial : target.hubUrl, key };
  if (!names.length) return list({ hub, say: writeSignin });

  // Closing the window or Control-C must also end the sign-in on the hub.
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => stop.abort());
  process.stdout.on("error", () => stop.abort());
  return signin(names[0]!, { ...TIMES, hub, say: writeSignin, link: writeSigninLink, open: trial || fromM4 ? undefined : openPage,
    input: process.stdin, terminal: !!process.stdin.isTTY, signal: stop.signal, port: trial ? 0 : PORT,
    onPort: trial ? port => writeSignin("(Trial: the last page is caught on port " + port + ".)") : undefined });
}

if (import.meta.main) {
  installErrorHandlers();
  process.exit(await main(process.argv.slice(2)));
}
