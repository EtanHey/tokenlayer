import { expect, test } from "bun:test";
import { refusedUrl } from "./support/refused-port";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { signinCommand, type Account } from "../src/modelcheck/accounts";
import { find, list, readAddress, signin, TIMES, wellFormed, type Options } from "../src/signin/signin";
import { remoteCommand, runRemote } from "../src/signin/main";
import { EMAIL, short, signinHub, type Mode } from "./support/signin-hub";

const CODE = "SECRETCODE";
const callback = (state: string, port = 54545) => "http://localhost:" + port + "/callback?code=" + CODE + "&state=" + state;

/** Runs the screen in this process against a stand-in hub. `act` plays the owner once the Claude page is up. */
async function screen(mode: Mode, act: (s: { state: string; port: number; type: (line: string) => void; close: () => void; abort: () => void; interruptAt: Promise<void> }) => unknown,
  name = EMAIL, extra: Partial<Options> = {}) {
  const hub = signinHub(mode), input = new PassThrough(), stop = new AbortController();
  const said: string[] = [], opened: string[] = [];
  let port = 0;
  try {
    const code = await signin(name, { ...TIMES, hub: { base: "http://127.0.0.1:" + hub.port, key: "trial" }, input, terminal: true, port: 0,
      onPort: p => { port = p; }, say: t => said.push(t), link: () => {}, signal: stop.signal, pollMs: 5, giveUpMs: 2000, checkMs: 300, serveMs: 100,
      open: url => { opened.push(url); void act({ state: hub.state, port, type: l => input.write(l + "\n"), close: () => input.end(), interruptAt: hub.interruptAt, abort: () => stop.abort() }); },
      ...extra });
    return { code, text: said.join("\n"), opened, calls: hub.calls, auth: hub.auth, late: hub.late };
  } finally { hub.stop(); }
}
const browser = async ({ state, port }: { state: string; port: number }) => { await fetch(callback(state, port).replace("localhost", "127.0.0.1")); };

test("a good sign-in, caught from the browser, ends with the account serving", async () => {
  const s = await screen("ok", async o => { await browser(o); await browser(o); }, EMAIL, { serveMs: 3000 });
  expect(s.code).toBe(0);
  expect(s.text).toContain("Account to use:  " + EMAIL + " (claude " + short("one") + ")");
  expect(s.text).toContain("SIGNED IN as " + EMAIL);
  expect(s.text).toContain("It has answered a request since, so agents can use it again.");
  expect(s.text).not.toContain(CODE);
  expect(s.opened).toHaveLength(1);
  expect(s.auth).toEqual({ provider: "claude", is_webui: false, auth_index: "one" });
  expect(s.calls.filter(c => c === "POST /oauth/callback")).toHaveLength(1);
  expect(s.calls).not.toContain("DELETE /oauth/session");
});

test("the short ID works too, and a pasted address after three wrong ones", async () => {
  const s = await screen("slow", ({ state, type }) => {
    for (const line of ["hello", "https://claude.ai/new", callback("old"), "http://localhost:54545/callback?state=" + state, callback(state)]) type(line);
  }, short("one").toUpperCase());
  expect(s.code).toBe(0);
  for (const said of ["That is not a web address", "That is a different page", "from an earlier try", "Part of that address is missing", "SIGNED IN as " + EMAIL]) expect(s.text).toContain(said);
});

test("says plainly when no request has shown that the account serves", async () => {
  const s = await screen("idle", browser);
  expect(s.code).toBe(0);
  expect(s.text).toContain("SIGNED IN as " + EMAIL);
  expect(s.text).toContain("I could not check that it answers requests");
  expect(s.text).not.toContain("agents can use it again");
});

test("a request that began before the sign-in and ends after it does not count as serving", async () => {
  const s = await screen("old", browser, EMAIL, { serveMs: 2500 });
  expect(s.late).toBe("dropped");
  expect(s.text).toContain("SIGNED IN as " + EMAIL);
  expect(s.text).toContain("I could not check that it answers requests");
});

test.each<[string, Mode, typeof browser | (() => void), string]>([
  ["says ok before it has an address", "early", () => {}, "NOT SIGNED IN. It took longer than 5 minutes."],
  ["says ok in a failed answer", "fault", browser, "I DON'T KNOW WHETHER IT WORKED. The hub did not confirm it in time."],
  ["says ok without naming the account", "unnamed", browser, "I DON'T KNOW WHETHER IT WORKED. The hub did not confirm it in time."],
])("is not taken as signed in when the hub %s", async (_name, mode, act, why) => {
  const s = await screen(mode, act, EMAIL, { giveUpMs: 150 });
  expect(s.code).toBe(1);
  expect(s.text).toContain(why);
  expect(s.text).not.toContain("\nSIGNED IN");
});

test.each<[string, Mode, string]>([
  ["does not confirm in time", "saving", "The hub did not confirm it in time."],
  ["forgets the sign-in", "restarted", "The hub no longer knows this sign-in. It may have restarted."],
  ["confirms, then stops answering", "gone", "The hub took the sign-in, but then stopped answering, so I could not check it."],
])("says the result is unknown when the hub has the address and %s", async (_name, mode, why) => {
  const s = await screen(mode, browser, EMAIL, { giveUpMs: 150 });
  expect(s.code).toBe(1);
  expect(s.text).toContain("I DON'T KNOW WHETHER IT WORKED. " + why + "\nTo see how the account stands, run ~/Gits/tokenlayer/scripts/signin without a name.");
  expect(s.text).not.toContain("NOT SIGNED IN");
});

test("says it did not work when the time is up and the hub confirms it cancelled", async () => {
  const s = await screen("waiting", browser, EMAIL, { giveUpMs: 150 });
  expect(s.text).toContain("NOT SIGNED IN. It took longer than 5 minutes.");
  expect(s.text).not.toContain("I DON'T KNOW");
});

test.each<[string, Mode, string]>([
  ["about the sign-in", "hung", "The window was closed while the hub was finishing the sign-in."],
  ["after confirming it", "gone", "The hub took the sign-in, but the window was closed before I could check it."],
])("Control-C ends the screen at once when the hub stops answering %s", async (_name, mode, why) => {
  let pressed = 0;
  const s = await screen(mode, async o => { await browser(o); await o.interruptAt; pressed = Date.now(); o.abort(); }, EMAIL, { checkMs: 60_000 });
  expect(Date.now() - pressed).toBeLessThan(1000);
  expect(s.code).toBe(1);
  expect(s.text).toContain("I DON'T KNOW WHETHER IT WORKED. " + why);
});

test.each<[Mode, string]>([
  ["other", "That was a different Claude account, so nothing was changed."],
  ["exchange", "Claude did not accept the sign-in code."],
  ["refused", "The sign-in was refused or cancelled on the Claude page."],
  ["swapped", "The hub now shows a different address for this account."],
])("not signed in: %s", async (mode, why) => {
  const s = await screen(mode, browser);
  expect(s.code).toBe(1);
  expect(s.text).toContain("NOT SIGNED IN. " + why);
  expect(s.text).not.toContain("\nSIGNED IN");
});

test.each<[string, Mode, string]>([
  ["the hub had no address before", "named", short("one")], ["only the letter case of the address changes", "recased", EMAIL],
])("a good sign-in stays a good one when %s", async (_name, mode, name) => {
  const s = await screen(mode, browser, name);
  expect(s.text).toContain("\nSIGNED IN as ");
  expect(s.text).not.toContain("NOT SIGNED IN");
  expect(s.code).toBe(0);
});

test.each<[string, Mode, boolean]>([["is already saving", "saving", false], ["confirms it cancelled", "waiting", true]])(
  "Control-C after the address was sent, when the hub %s", async (_name, mode, known) => {
    const s = await screen(mode, async o => { await browser(o); await o.interruptAt; o.abort(); });
    expect(s.code).toBe(1);
    expect(s.text).toContain("The window was closed");
    expect(s.text.includes("NOT SIGNED IN")).toBe(known);
    expect(s.text.includes("I DON'T KNOW WHETHER IT WORKED")).toBe(!known);
    expect(s.text.includes("run ~/Gits/tokenlayer/scripts/signin without a name")).toBe(!known);
    expect(s.calls.filter(c => c === "DELETE /oauth/session")).toHaveLength(1);
  });

test.each<[string, Mode, string, string, Partial<Options>]>([
  ["an unknown address", "ok", "nobody@example.com", "The hub has no account nobody@example.com.", {}],
  ["an unknown short ID", "ok", "0000", "The hub has no account 0000.", {}],
  ["another provider's account", "ok", "codex@example.com", "is not a Claude account", {}],
  ["a switched-off account", "ok", "off@example.com", "is switched off on the hub", {}],
  ["an address two accounts share", "ok", "twin@example.com", "Use one of these instead: " + short("twin-a") + ", " + short("twin-b"), {}],
  ["an account the hub lists without an index", "ok", "bare@example.com", "bare@example.com cannot be signed in with this command: the hub lists it without an index. Tell the tokenlayer lead.", {}],
  ["no person at the keyboard", "ok", EMAIL, "Only the owner can do this", { terminal: false }],
  ["a sign-in not tied to the account", "unbound", EMAIL, "did not tie this sign-in to the right account", {}],
  ["a sign-in tied to another account", "ok", "other@example.com", "did not tie this sign-in to the right account", {}],
  ["a link that is not Claude's", "link", EMAIL, "not Claude's sign-in page", {}],
])("opens nothing for %s", async (_name, mode, name, why, extra) => {
  const s = await screen(mode, () => {}, name, extra);
  expect(s.code).toBe(1);
  expect(s.text).toContain(why);
  expect(s.opened).toEqual([]);
  // A sign-in the hub had already started is ended there too; the others never start one.
  const started = s.calls.includes("POST /oauth/auth-url");
  expect(started).toBe(/tie|not Claude's/.test(why));
  expect(s.calls.includes("DELETE /oauth/session")).toBe(started);
});

test.each<[string, "close" | "abort" | "wait", string]>([
  ["the window closes", "close", "The window was closed"], ["Control-C", "abort", "The window was closed"], ["nobody answers", "wait", "It took longer than 5 minutes."],
])("ends the sign-in on the hub when %s", async (_name, how, why) => {
  const s = await screen("ok", o => { if (how !== "wait") o[how](); }, EMAIL, { giveUpMs: 60 });
  expect(s.code).toBe(1);
  expect(s.text).toContain(why);
  expect(s.calls.at(-1)).toBe("DELETE /oauth/session");
});

test("a hub that does not answer, or refuses the key, is said plainly and nothing opens", async () => {
  const said: string[] = [];
  const hub = { base: refusedUrl, key: "trial" };
  expect(await list({ hub, say: t => said.push(t) })).toBe(1);
  expect((await screen("ok", () => {}, EMAIL, { hub })).text).toContain("NOT SIGNED IN. The hub did not answer.");
  expect(said).toEqual(["The hub did not answer. Check that it is running on the M1."]);
  const live = signinHub("ok");
  try { expect((await screen("ok", () => {}, EMAIL, { hub: { base: "http://127.0.0.1:" + live.port, key: "wrong" } })).text).toContain("The hub refused the management key"); }
  finally { live.stop(); }
});

test("the command in an alarm finds exactly the account the alarm is about", async () => {
  const hub = signinHub("ok");
  try {
    const res = await fetch("http://127.0.0.1:" + hub.port + "/v8/management/credentials", { headers: { Authorization: "Bearer trial" } });
    const { files } = await res.json() as { files: Account[] };
    const live = files.filter(f => f.provider === "claude" && !f.disabled && f.auth_index);
    expect(live).toHaveLength(5);
    for (const f of live) {
      const name = signinCommand(f, files).split(" ")[1]!;
      expect(wellFormed(name)).toBe(true);
      expect(find(name, files)).toEqual({ account: f });
    }
  } finally { hub.stop(); }
});

test("only an address or a short ID ever reaches the M1's shell", () => {
  for (const bad of ["", "abc", "$(id)@example.com", "a;id@example.com", "a b@example.com", "--from-m4", "x".repeat(17), "`id`"]) expect(wellFormed(bad)).toBe(false);
  expect(remoteCommand([EMAIL])).toEqual(["/usr/bin/ssh", "-t", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5",
    "-L", "54545:127.0.0.1:54545", "m1", "~/Gits/tokenlayer/scripts/signin --from-m4 " + EMAIL]);
  expect(remoteCommand([]).slice(-2)).toEqual(["m1", "~/Gits/tokenlayer/scripts/signin --from-m4"]);
  expect(readAddress("http://127.0.0.1:54545/callback?code=x&state=s", "s")).toHaveProperty("problem");
});

test("on the M4 the M1's screen is shown as it is, its Claude link opens once, and its result is kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "signin-ssh-"));
  try {
    const link = "https://claude.ai/oauth/authorize?state=s&code_challenge=c", ssh = join(dir, "ssh");
    // The link arrives in two pieces, with the line ends a remote terminal sends.
    writeFileSync(ssh, "#!/bin/sh\nprintf 'Account\\r\\n" + link.slice(0, 40) + "'\nsleep 0.2\nprintf '" + link.slice(40) + "\\r\\nagain\\r\\n" + link + "\\r\\n'\nexit 7\n");
    chmodSync(ssh, 0o755);
    const opened: string[] = [], shown: Uint8Array[] = [];
    expect(await runRemote([ssh], url => opened.push(url), b => shown.push(b))).toBe(7);
    expect(opened).toEqual([link]);
    expect(Buffer.concat(shown).toString()).toBe("Account\r\n" + link + "\r\nagain\r\n" + link + "\r\n");
  } finally { rmSync(dir, { recursive: true }); }
});

/** The real scripts/signin, in a real terminal, with an empty home folder: it can find no key of ours. */
async function real(args: string[], act?: (text: string, terminal: Bun.Terminal, kill: (signal: NodeJS.Signals) => void) => void, terminal = true) {
  const home = mkdtempSync(join(tmpdir(), "signin-home-"));
  const command = [join(import.meta.dir, "../scripts/signin"), ...args], env = { PATH: process.env.PATH, HOME: home };
  try {
    if (!terminal) {
      const p = Bun.spawn(command, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      return { text: await new Response(p.stdout).text(), code: await p.exited };
    }
    let text = "";
    const eof = Promise.withResolvers<void>();
    const p = Bun.spawn(command, { env, terminal: {
      cols: 200,
      exit: () => eof.resolve(),
      data: (t, bytes) => {
        text += Buffer.from(bytes).toString();
        act?.(text, t, signal => p.kill(signal));
        if (t.closed) eof.resolve(); // The owner closed the window.
      },
    } });
    const code = await p.exited;
    await eof.promise;
    p.terminal?.close();
    return { text: text.replaceAll("\r\n", "\n"), code };
  } finally { rmSync(home, { recursive: true }); }
}

test("the real script signs in against the stand-in hub and prints no code and no key", async () => {
  const hub = signinHub("ok");
  let sent = false;
  try {
    const s = await real([EMAIL, "--trial-port=" + hub.port], text => {
      const port = /caught on port (\d+)/.exec(text)?.[1];
      if (!port || sent || !text.includes("You have 5 minutes.")) return;
      sent = true;
      void fetch(callback(hub.state, Number(port)).replace("localhost", "127.0.0.1"));
    });
    expect(s.text).toContain("Account to use:  " + EMAIL + " (claude " + short("one") + ")");
    expect(s.text).toContain("https://claude.ai/oauth/authorize?");
    expect(s.text).toContain("SIGNED IN as " + EMAIL);
    expect(s.text).toContain("It has answered a request since");
    expect(s.text).not.toContain(CODE);
    expect(s.text).not.toContain("[redacted]");
    expect(s.code).toBe(0);
  } finally { hub.stop(); }
}, 20_000);

test("the real script lists the accounts by email without a name, and refuses to start without a terminal", async () => {
  const hub = signinHub("ok"), trial = "--trial-port=" + hub.port;
  try {
    const listed = await real([trial], undefined, false);
    expect(listed.code).toBe(0);
    const line = (name: string) => listed.text.split("\n").find(l => l.includes(name)) ?? "";
    expect(line(EMAIL + " (claude " + short("one") + ")")).toContain("NEEDS A SIGN-IN");
    expect(line("other@example.com")).toContain("signed in, last answered");
    expect(line("claude " + short("three"))).toContain("NEEDS A SIGN-IN");
    expect(line("bare@example.com")).toContain("NEEDS A SIGN-IN, but not with this command (tell the tokenlayer lead)");
    expect(line("off@example.com")).toContain("switched off");
    expect(listed.text).not.toMatch(/codex|redacted/);
    expect(listed.text).toContain("To sign one in: ~/Gits/tokenlayer/scripts/signin <email or short ID>");
    const refused = await real([EMAIL, trial], undefined, false);
    expect([refused.code, refused.text.includes("Only the owner can do this")]).toEqual([1, true]);
    expect(hub.calls).toEqual(["GET /credentials", "GET /credentials"]);
    expect((await real(["two", "names@example.com"], undefined, false)).code).toBe(2);
    expect((await real([EMAIL], undefined, false)).text).toContain("no management key for the hub");
  } finally { hub.stop(); }
}, 20_000);

test("Control-C ends the real script when the hub confirmed the sign-in and then went silent", async () => {
  const hub = signinHub("gone");
  let sent = false, pressed = 0;
  try {
    const run = real([EMAIL, "--trial-port=" + hub.port], (text, terminal) => {
      if (!sent && text.includes("You have 5 minutes.")) { sent = true; terminal.write(callback(hub.state) + "\n"); }
      // The first list came before the sign-in; the second is the one that is never answered.
      if (sent && !pressed && text.includes("Address accepted")) {
        pressed = -1;
        void (async () => {
          while (hub.calls.filter(c => c === "GET /credentials").length < 2) await Bun.sleep(20);
          pressed = Date.now();
          terminal.write("\x03");
        })();
      }
    });
    const s = await run;
    expect(Date.now() - pressed).toBeLessThan(3000);
    expect(s.code).toBe(1);
    expect(s.text).toContain("I DON'T KNOW WHETHER IT WORKED. The hub took the sign-in, but the window was closed before I could check it.");
  } finally { hub.stop(); }
}, 20_000);

const endings = {
  "Control-C": t => { t.write("\x03"); }, "SIGTERM": (_t, kill) => kill("SIGTERM"), "a closed window": t => t.close(),
} satisfies Record<string, (t: Bun.Terminal, kill: (signal: NodeJS.Signals) => void) => void>;
test.each(Object.entries(endings).flatMap(([name, end]) => [[name, "before", end], [name, "after", end]] as const))(
  "the real script ends the sign-in on the hub on %s, %s the address was sent", async (name, when, end) => {
    const hub = signinHub("saving");
    let sent = false, ended = false;
    try {
      const s = await real([EMAIL, "--trial-port=" + hub.port], (text, terminal, kill) => {
        if (!text.includes("You have 5 minutes.")) return;
        if (when === "after" && !sent) { sent = true; terminal.write(callback(hub.state) + "\n"); }
        if (!ended && (when === "before" || text.includes("Address accepted"))) { ended = true; end(terminal, kill); }
      });
      expect(ended).toBe(true);
      expect(s.code).toBe(1);
      expect(hub.calls.filter(c => c === "DELETE /oauth/session")).toHaveLength(1);
      // Nobody can read a closed window.
      if (name !== "a closed window") expect(s.text).toContain(when === "before" ? "NOT SIGNED IN. The window was closed" : "I DON'T KNOW WHETHER IT WORKED");
    } finally { hub.stop(); }
  }, 20_000);
