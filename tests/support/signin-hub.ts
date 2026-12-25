// A stand-in hub for the sign-in command: the answers CLIProxyAPI 8.1.36 gives to the calls it makes, with invented
// accounts. It refuses any key but "trial", so a real key sent here by mistake shows up as a failure.
// By hand: bun tests/support/signin-hub.ts ok   (prints its port)
import { labelHash } from "../../src/lib/hash";

/** ok: signs in and serves. idle: signs in, no request follows. slow: shows the new state late. other: another account
 * approved. exchange, refused: the hub's own refusals. unbound: not tied to the account asked for. link: not Claude's page.
 * swapped: the account comes back with another address. named: it had none before. recased: only the letter case changes.
 * saving: the hub is already saving, so a cancel comes too late. waiting: the hub has the address but can still cancel. */
export type Mode = "ok" | "idle" | "slow" | "other" | "exchange" | "refused" | "unbound" | "link" | "swapped" | "named" | "recased" | "saving" | "waiting";

export const EMAIL = "someone@example.com";
export const short = (index: string) => labelHash(index).slice(0, 4);
const iso = (at: number) => new Date(Math.floor(at / 1000) * 1000).toISOString().replace(".000", "");

export function signinHub(mode: Mode, port = 0) {
  const state = "trialstate" + crypto.randomUUID().slice(0, 8);
  const calls: string[] = [];
  let got = false, polls = 0, listed = 0;
  const hub = { state, calls, port: 0, auth: undefined as unknown, stop: () => web.stop(true) };
  const files = () => {
    if (got) listed++;
    const now = Date.now();
    const signed = got && ["ok", "idle", "swapped", "named", "recased"].includes(mode) || (mode === "slow" && listed > 3);
    const email = mode === "named" && !signed ? undefined : mode === "swapped" && signed ? "stranger@example.com"
      : mode === "recased" && signed ? "SOMEONE@example.com" : EMAIL;
    const good = { provider: "claude", account_type: "oauth", status: "active", disabled: false, requires_sign_in: false, priority: 50,
      access_token_expires_at: iso(now + 4 * 3600_000), last_inference_verified_at: iso(now - 60_000) };
    const bad = { status: "error", unavailable: true, requires_sign_in: true, status_message: "unauthorized (refresh token invalid)",
      access_token_expires_at: iso(now - 3600_000), last_inference_verified_at: iso(now - 3600_000) };
    return [
      { ...good, id: "claude-one.json", auth_index: "one", email,
        ...(signed ? { access_token_expires_at: iso(now + 8 * 3600_000), last_inference_verified_at: iso(mode === "ok" ? now + 1000 : now - 3600_000) } : bad) },
      { ...good, id: "claude-two.json", auth_index: "two", email: "other@example.com" },
      { ...good, ...bad, id: "claude-three.json", auth_index: "three" },
      { ...good, id: "claude-off.json", auth_index: "off", email: "off@example.com", disabled: true, status: "disabled" },
      { ...good, id: "claude-a.json", auth_index: "twin-a", email: "twin@example.com" },
      { ...good, id: "claude-b.json", auth_index: "twin-b", email: "twin@example.com" },
      { ...good, id: "codex.json", auth_index: "codex", provider: "codex", email: "codex@example.com" },
    ];
  };
  const web = Bun.serve({ port, hostname: "127.0.0.1", async fetch(req) {
    const url = new URL(req.url), path = url.pathname.replace("/v8/management", "");
    const reply = (body: unknown, status = 200) => Response.json(body, { status });
    calls.push(req.method + " " + path);
    if (req.headers.get("authorization") !== "Bearer trial") return reply({ error: "not the trial key" }, 401);
    if (path === "/credentials") return reply({ files: files() });
    if (path === "/oauth/auth-url") {
      hub.auth = await req.json();
      const page = mode === "link" ? "https://claude.example.com/oauth/authorize" : "https://claude.ai/oauth/authorize";
      return reply({ status: "ok", state, target_auth_id: mode === "unbound" ? undefined : "claude-one.json",
        url: page + "?redirect_uri=" + encodeURIComponent("http://localhost:54545/callback") + "&state=" + state + "&code_challenge=trialchallenge" });
    }
    if (path === "/oauth/callback") {
      const back = new URL((await req.json() as { redirect_url: string }).redirect_url);
      if (back.searchParams.get("state") !== state) return reply({ status: "error", error: "unknown or expired state" }, 404);
      if (got) return reply({ status: "error", error: "oauth flow is already completed" }, 409);
      got = true;
      return reply({ status: "ok" });
    }
    if (path === "/oauth/status") {
      if (!got || ++polls < 2 || mode === "saving" || mode === "waiting") return reply({ status: "wait" });
      if (mode === "other") return reply({ status: "error", error: "Authenticated account does not match target credential" });
      if (mode === "exchange") return reply({ status: "error", error: "Failed to exchange authorization code for tokens" });
      if (mode === "refused") return reply({ status: "error", error: "Bad request" });
      return reply({ status: "ok" });
    }
    if (path === "/oauth/session") return reply({ status: "ok", cancelled: !(got && mode === "saving") });
    return reply({}, 404);
  } });
  hub.port = web.port!;
  return hub;
}

if (import.meta.main) console.log("stand-in hub on port " + signinHub((process.argv[2] ?? "ok") as Mode).port);
