// The owner's sign-in screen for a Claude account on the hub. No model is used, no request is sent to Claude, and no
// token, key or sign-in code is ever printed. Only the owner can finish it: they approve on the Claude page.
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { accountEmail } from "../lib/account-email";
import { SIGNIN } from "../lib/egress";
import { accountLabel, isOff, needsSignIn, shortId, valid, type Account } from "../modelcheck/accounts";
import { claude } from "../usage/recovery-transfer";

export const PORT = 54545;
const PAGE = "http://localhost:" + PORT;

export type Options = {
  hub: { base: string; key: string };
  /** Prints text; the account addresses in it are kept, everything else secret-looking is redacted. */
  say: (text: string, addresses?: string[]) => void;
  link: (url: string) => void;
  /** Opens the Claude page. Absent when the owner's browser is on another Mac. */
  open?: (url: string) => void;
  input: NodeJS.ReadableStream;
  /** A person is at the keyboard. */
  terminal: boolean;
  /** Where the Claude page sends the browser back to. Trials use 0, for any free port, and hear it from onPort. */
  port: number;
  onPort?: (port: number) => void;
  signal: AbortSignal;
  pollMs: number; giveUpMs: number; serveMs: number;
  /** A request that ends this soon after the sign-in may have started on the old token, so it proves nothing. */
  settleMs: number;
};
/** The hub itself gives up after five minutes. */
export const TIMES = { pollMs: 1000, giveUpMs: 290_000, serveMs: 60_000, settleMs: 5_000 };

type Body = Record<string, unknown>;
const ms = (v: unknown) => typeof v === "string" ? Date.parse(v) || 0 : 0;
const text = (v: unknown) => typeof v === "string" ? v : "";
const time = (at: number) => new Date(at).toLocaleString("en-GB",
  { timeZone: "Asia/Jerusalem", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

function client(hub: Options["hub"]) {
  const call = async (path: string, init: RequestInit = {}) => {
    try {
      const res = await fetch(hub.base + "/v8/management" + path, { ...init, redirect: "error", signal: AbortSignal.timeout(20_000),
        headers: { Authorization: "Bearer " + hub.key, "Content-Type": "application/json" } });
      return { status: res.status, body: (await res.json().catch(() => null) ?? {}) as Body };
    } catch { return { status: 0, body: {} as Body }; }
  };
  const accounts = async () => {
    const { status, body } = await call("/credentials");
    if (!status) throw Error("The hub did not answer. Check that it is running on the M1.");
    if (status === 401 || status === 403) throw Error("The hub refused the management key on this Mac.");
    if (status !== 200 || !Array.isArray(body.files)) throw Error("The hub answered " + status + " instead of its list of accounts.");
    return (body.files as unknown[]).filter(valid);
  };
  return { call, accounts };
}

const nameOf = (f: Account, all: Account[]) => {
  const email = accountEmail(f.email), id = "claude " + shortId(f, all);
  return email ? email + " (" + id + ")" : id;
};
const kept = (...accounts: Account[]) => accounts.flatMap(f => accountEmail(f.email) ?? []);

/** An address or a short ID, in the only shapes that are ever sent on to the M1's shell. */
export const wellFormed = (name: string) => !!accountEmail(name) || /^[0-9a-f]{4,16}$/i.test(name);

/** The one live Claude account this name means, or what is wrong with the name. */
export function find(name: string, all: Account[]): { account: Account } | { problem: string } {
  const wanted = name.toLowerCase();
  const found = all.filter(f => wanted.includes("@") ? accountEmail(f.email)?.toLowerCase() === wanted : accountLabel(f).startsWith(wanted));
  const mine = found.filter(claude), live = mine.filter(f => !isOff(f));
  if (live.length === 1) return { account: live[0]! };
  if (live.length) return { problem: "More than one Claude account on the hub matches " + name + ". Use one of these instead: "
    + live.map(f => shortId(f, all)).join(", ") + "." };
  if (mine.length) return { problem: name + " is switched off on the hub, so a sign-in would not bring it back." };
  if (found.length) return { problem: name + " is not a Claude account, and this command signs in only those." };
  return { problem: "The hub has no account " + name + "." };
}

/** Is this the address Claude sent the browser back to, for this very sign-in? */
export function readAddress(typed: string, state: string): { address: string } | { problem: string } {
  let u: URL;
  try { u = new URL(typed.trim()); } catch { return { problem: "That is not a web address. Copy the whole address, starting with " + PAGE }; }
  if (u.origin !== PAGE || u.pathname !== "/callback") return { problem: "That is a different page. The right address starts with " + PAGE + "/callback" };
  if (u.searchParams.get("state") !== state) return { problem: "That address is from an earlier try. Use the page that opened just now." };
  if (!u.searchParams.get("code") && !u.searchParams.get("error")) return { problem: "Part of that address is missing. Copy all of it." };
  return { address: u.toString() };
}

/** Claude's own page, for this sign-in, coming back to this screen. */
export function claudePage(url: string, state: string) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && ["claude.ai", "claude.com"].includes(u.host)
      && u.searchParams.get("state") === state && u.searchParams.get("redirect_uri") === PAGE + "/callback";
  } catch { return false; }
}

export async function list(o: Pick<Options, "hub" | "say">): Promise<number> {
  let all: Account[];
  try { all = await client(o.hub).accounts(); } catch (e) { o.say((e as Error).message); return 1; }
  const mine = all.filter(claude);
  if (!mine.length) { o.say("The hub has no Claude accounts."); return 0; }
  const lines = mine.map(f => {
    const served = ms(f.last_inference_verified_at);
    const state = isOff(f) ? "switched off" : needsSignIn(f) ? "NEEDS A SIGN-IN" : "signed in";
    return "  " + nameOf(f, all) + ": " + state + ", " + (served ? "last answered " + time(served) : "no answered request on record");
  });
  o.say(["Claude accounts on the hub (Israel time):", ...lines, "", "To sign one in: " + SIGNIN + " <email or short ID>"].join("\n"), kept(...mine));
  return 0;
}

const page = (title: string, body: string) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font:20px system-ui;margin:15vh auto;max-width:32em;padding:0 1em"><h1>${title}</h1><p>${body}</p>`;

/** Why the hub stopped, in our words: its own text is never printed. */
function reason(error: string) {
  if (/does not match/i.test(error)) return "That was a different Claude account, so nothing was changed.";
  if (/timeout/i.test(error)) return "It took longer than 5 minutes, so the hub gave up.";
  if (/exchange/i.test(error)) return "Claude did not accept the sign-in code.";
  if (/bad request/i.test(error)) return "The sign-in was refused or cancelled on the Claude page.";
  if (/unknown or expired/i.test(error)) return "The hub no longer knows this sign-in. It may have restarted.";
  return "The hub stopped the sign-in.";
}

export async function signin(name: string, o: Options): Promise<number> {
  const { call, accounts } = client(o.hub);
  const stop = (why: string, ...addresses: string[]) => {
    o.say("\nNOT SIGNED IN. " + why + "\n", addresses);
    return 1;
  };
  let all: Account[];
  try { all = await accounts(); } catch (e) { return stop((e as Error).message); }
  const found = find(name, all);
  if ("problem" in found) return stop(found.problem + "\nTo see the accounts, run " + SIGNIN + " without a name.", ...accountEmail(name) ? [name] : []);
  const before = found.account, who = nameOf(before, all), mine = kept(before);
  if (!o.terminal) return stop("Only the owner can do this, in a Terminal window: it ends on the Claude page.");

  // Tied to this one account: the hub refuses a sign-in by any other and changes nothing.
  const started = await call("/oauth/auth-url", { method: "POST",
    body: JSON.stringify({ provider: "claude", is_webui: false, auth_index: before.auth_index }) });
  const state = text(started.body.state), url = text(started.body.url);
  if (started.status !== 200 || !state) return stop("The hub could not start a sign-in (it answered " + started.status + ").");
  const cancel = () => call("/oauth/session?state=" + encodeURIComponent(state), { method: "DELETE" });
  if (!before.auth_index || started.body.target_auth_id !== before.id) {
    await cancel();
    return stop("The hub did not tie this sign-in to the right account, so I stopped before the Claude page.");
  }
  if (!claudePage(url, state)) { await cancel(); return stop("The hub gave a link that is not Claude's sign-in page, so I did not open it."); }

  // `reached`: the hub has, or may have, the address, so it may finish the sign-in without this screen.
  let sent = false, reached = false, closed = false, pending = true;
  const leave = async () => {
    pending = false;
    const { body } = await cancel();
    if (!reached || body.cancelled === true) return stop("The window was closed before the sign-in finished.");
    o.say("\nI DON'T KNOW WHETHER IT WORKED. The window was closed while the hub was finishing the sign-in."
      + "\nTo see how the account stands, run " + SIGNIN + " without a name.\n");
    return 1;
  };
  const send = async (address: string) => {
    if (sent) return;
    sent = reached = true;
    const { status } = await call("/oauth/callback", { method: "POST", body: JSON.stringify({ provider: "claude", redirect_url: address }) });
    if (status === 200) return o.say("Address accepted. Finishing the sign-in...");
    sent = false;
    o.say("The hub did not accept that address. Copy the full address of the last page and paste it again.");
  };
  const answer: RequestListener = (req, res) => {
    const got = readAddress(PAGE + (req.url ?? "/"), state);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if ("address" in got) { res.end(page("Almost done", "Go back to the Terminal window. It says when the sign-in worked.")); void send(got.address); }
    else { res.statusCode = 400; res.end(page("Not the right page", got.problem)); }
  };
  // A browser may read "localhost" as either address, so listen on both.
  const hosts = o.port ? ["127.0.0.1", "::1"] : ["127.0.0.1"];
  const servers = hosts.map(() => createServer(answer));
  const listening = await Promise.all(servers.map((web, i) => new Promise<boolean>(done => {
    web.once("error", () => done(false));
    web.listen(o.port, hosts[i], () => done(true));
  })));
  const typed = createInterface({ input: o.input });
  typed.on("close", () => { closed = true; });
  typed.on("line", line => {
    if (!line.trim()) return;
    const got = readAddress(line, state);
    if ("address" in got) void send(got.address); else o.say(got.problem);
  });

  try {
    o.say("\nSigning a Claude account in again. Nothing changes until you approve it on the Claude page.\n\nAccount to use:  " + who
      + (needsSignIn(before) ? "" : "\n(The hub says this account does not need a sign-in. You can still go on, or press Control-C.)"), mine);
    if (!listening.includes(true)) o.say("(This Mac can't catch the last page by itself, so please paste its address here.)");
    else o.onPort?.((servers[listening.indexOf(true)]!.address() as AddressInfo).port);
    o.say("\n1. The Claude page opens in your browser. Check that it shows " + (mine[0] ?? "the right account") + ", then approve."
      + "\n   Wrong account, or no page? Copy this link into a private window and sign in there:\n", mine);
    o.link(url);
    o.say("\n2. Come back here. It normally finishes by itself within a few seconds."
      + "\n   If your browser shows a page that can't load, copy its full address, paste it here and press Return.\n\nYou have 5 minutes.");
    o.open?.(url);

    const until = Date.now() + o.giveUpMs;
    while (pending) {
      await Bun.sleep(o.pollMs);
      if (o.signal.aborted || (closed && !sent)) return await leave();
      const { body } = await call("/oauth/status?state=" + encodeURIComponent(state));
      if (body.status === "error") { pending = false; return stop(reason(text(body.error)) + "\nRun the same command again to retry."); }
      if (body.status === "ok") pending = false;
      else if (Date.now() > until) return stop(sent ? "The hub did not confirm it in time. To see how the account stands, run " + SIGNIN + " without a name."
        : "It took longer than 5 minutes.\nRun the same command again to retry.");
    }

    // The hub may need a moment to show the new sign-in.
    const at = Date.now();
    let after: Account | undefined, heard = false, done = false;
    for (let i = 0; i < 15 && !done; i++) {
      if (i) await Bun.sleep(o.pollMs);
      try { after = (await accounts()).find(f => f.id === before.id); heard = true; } catch { continue; }
      const expires = ms(after?.access_token_expires_at);
      done = !!after && after.requires_sign_in === false && !needsSignIn(after) && !isOff(after)
        && expires > Date.now() && expires !== ms(before.access_token_expires_at);
    }
    if (!heard) return stop("The hub took the sign-in, but then stopped answering, so I could not check it.");
    if (!done) return stop("The hub took the sign-in, but still does not show the account as signed in.");
    // The hub compares addresses without case too, and may learn one it did not have.
    const was = accountEmail(before.email)?.toLowerCase();
    if (was && accountEmail(after!.email)?.toLowerCase() !== was) return stop("The hub now shows a different address for this account. Tell the tokenlayer lead.");
    o.say("\nSIGNED IN as " + who + ".\nChecking that it answers requests. This takes up to a minute; you can close the window.", mine);

    // Only a request an agent sends through the hub can prove it: this screen sends none of its own.
    while (Date.now() < at + o.serveMs && !o.signal.aborted) {
      await Bun.sleep(o.pollMs);
      const now = await accounts().catch(() => []);
      if (ms(now.find(f => f.id === before.id)?.last_inference_verified_at) > at + o.settleMs) {
        o.say("It has answered a request since, so agents can use it again.\n");
        return 0;
      }
    }
    o.say("I could not check that it answers requests: the hub shows none on the new sign-in yet."
      + "\nTo look again later, run " + SIGNIN + " without a name.\n");
    return 0;
  } finally {
    if (pending) await cancel();
    typed.close();
    for (const web of servers) { web.close(); web.closeAllConnections(); }
  }
}
