import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { hubTarget } from "../src/hubupdate/target";
import { readVendorIdentity } from "../src/dashboard/identity";
import { allowed, plan, type Observation } from "../src/fable/core";
import { reconcile } from "../src/fable/recovery";
import { accountDomain, plainEmail } from "../src/lib/account-email";
import { sanitizeOutput } from "../src/lib/egress";
import { labelHash } from "../src/lib/hash";
import { troubles } from "../src/modelcheck/accounts";
import { check, newest } from "../src/modelcheck/main";
import { models, observed, state } from "./fable/fixtures";

const tag = "v0.1.18-nightly.20261221.10";
const older = "v0.1.18-nightly.20261221.9";
const manifest = {
  currentModels: { claudeAgent: ["claude-opus-5-6"] },
  providers: { claudeAgent: { models: [{ slug: "claude-sonnet-4-5", status: "legacy", aliases: ["sonnet"] }] } },
};
const key = "fixture-private-value";
const mgmt = "fixture-management-value";
function fixture(now = new Date()) {
  const dir = mkdtempSync(tmpdir() + "/modelcheck-");
  const target = hubTarget(dir);
  target.envFile = dir + "/fixture";
  writeFileSync(target.envFile, target.accessKeyVar + "=" + key + "\n" + target.mgmtKeyVar + "=" + mgmt);
  const inbox = dir + "/inbox";
  const lines: string[] = [];
  const options = {
    target, inbox, state: dir, stored: dir + "/fable-switch.json", log: (line: string) => lines.push(line),
    now, latest: () => tag, installed: () => older,
    accounts: [] as object[],
    /** What the hub lists as each account's models; every model for an account that is not named here. */
    catalogs: {} as Record<string, unknown>,
    get: async (url: string, headers: HeadersInit): Promise<Response> => {
      if (!url.endsWith("/v1/models")) return Response.json(manifest);
      if (new Headers(headers).get("authorization") !== "Bearer " + key) return new Response(key, { status: 401 });
      return Response.json({ data: [{ id: "claude-sonnet-4-5" }] });
    },
  };
  const routed = {
    ...options,
    get: (url: string, headers: HeadersInit) => {
      const ok = new Headers(headers).get("authorization") === "Bearer " + mgmt, { pathname, searchParams } = new URL(url);
      if (pathname === "/v8/management/credentials/models") {
        const id = searchParams.get("name")!, listed = id in options.catalogs ? options.catalogs[id] : models;
        return Promise.resolve(!ok || listed === undefined ? new Response(mgmt, { status: 500 })
          : Response.json({ models: Array.isArray(listed) ? listed.map(m => ({ id: m })) : listed }));
      }
      if (!url.endsWith("/v8/management/credentials")) return options.get(url, headers);
      return Promise.resolve(ok ? Response.json({ files: options.accounts }) : new Response(mgmt, { status: 401 }));
    },
  };
  return { options, routed, lines, alarm: () => existsSync(inbox) ? readFileSync(inbox, "utf8") : "",
    [Symbol.dispose]: () => rmSync(dir, { recursive: true }) };
}

test("numeric nightly order and a gap shared by both tags, once per Jerusalem day and set", async () => {
  expect(newest([tag, older])).toBe(tag);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" });
  const after = new Date();
  after.setUTCSeconds(0, 0);
  const today = day.format(after);
  while (day.format(after) === today) after.setUTCMinutes(after.getUTCMinutes() + 1);
  const before = new Date(after.getTime() - 60_000);
  using f = fixture(before);
  expect(await check({ ...f.routed, now: f.options.now })).toBe(1);
  expect(await check({ ...f.routed, now: f.options.now })).toBe(1);
  expect(f.alarm()).toContain("MODEL GAP: claude-opus-5-6");
  expect(f.alarm()).toContain("The hub refuses these models until its catalog lists them.");
  expect(f.alarm()).toContain(older);
  expect(f.alarm()).toContain(tag);
  expect(f.alarm().match(/### /g)).toHaveLength(1);
  f.options.get = async url => Response.json(url.endsWith("/models") ? { data: [] } : manifest);
  expect(await check({ ...f.routed, now: f.options.now })).toBe(1);
  expect(f.alarm()).toContain("claude-sonnet-4-5");
  f.options.now = after;
  expect(await check({ ...f.routed, now: f.options.now })).toBe(1);
  expect(f.alarm().match(/### /g)).toHaveLength(3);
});

test("all canonical models covered, no alarm for aliases", async () => {
  using f = fixture();
  f.options.get = async url => Response.json(url.endsWith("/models")
    ? { data: [{ id: "claude-opus-5-6" }, { id: "claude-sonnet-4-5" }] } : manifest);
  expect(await check({ ...f.routed, now: f.options.now })).toBe(0);
  expect(f.alarm()).toBe("");
});

function shortNames(...available: string[]) {
  const models = [{ slug: "claude-haiku-4-5" }, { slug: "claude-opus-4-5" }];
  return async (url: string) => Response.json(url.endsWith("/models")
    ? { data: available.map(id => ({ id })) }
    : { ...manifest, providers: { claudeAgent: { models } } });
}

test("both short names listed alongside all current models leave the inbox untouched", async () => {
  using f = fixture();
  f.options.get = shortNames("claude-opus-5-6", "claude-haiku-4-5", "claude-opus-4-5");
  expect(await check(f.routed)).toBe(0);
  expect(existsSync(f.options.inbox)).toBe(false);
});

test.each([
  ["claude-haiku-4-5", "claude-opus-4-5"],
  ["claude-opus-4-5", "claude-haiku-4-5"],
])("MODEL GAP when the hub drops %s", async (missing, available) => {
  using f = fixture();
  f.options.get = shortNames("claude-opus-5-6", available);
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("MODEL GAP: " + missing);
  expect(f.alarm()).not.toContain(available);
});

test("unreadable sources alarm separately once and never echo credentials", async () => {
  using f = fixture();
  await check({ ...f.routed, now: f.options.now });
  f.options.get = async url => {
    if (url.endsWith("/models")) throw Error("Bearer " + key);
    return Response.json({});
  };
  // The gap, then the hub at once, then the two GitHub reads at their second miss.
  for (const posts of [2, 3, 3]) {
    expect(await check({ ...f.routed, now: f.options.now })).toBe(2);
    expect(f.alarm().match(/### /g)).toHaveLength(posts);
  }
  expect(f.alarm()).toContain("UNREADABLE");
  expect(f.alarm().split("UNREADABLE").at(-1)).not.toContain("The hub refuses");
  expect(f.lines.join("") + f.alarm()).not.toContain(key);
});

test("CLI requires an inbox before looking up tags or contacting the hub", () => {
  using f = fixture();
  const result = Bun.spawnSync([process.execPath, "src/modelcheck/main.ts"], {
    env: { HOME: f.options.state, PATH: f.options.state },
  });
  expect(result.exitCode).toBe(2);
  expect(result.stdout.toString()).toBe("--inbox is required\n");
});

const minutesAgo = (now: Date, minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
const account = (id: string, now: Date, age: number, extra = {}) => ({
  id, auth_index: id, provider: "claude", account_type: "oauth", status: "active", disabled: false, priority: 50,
  quota: { observed_at: minutesAgo(now, age) }, ...extra,
});
const covered = async (url: string) => Response.json(url.endsWith("/models")
  ? { data: [{ id: "claude-opus-5-6" }, { id: "claude-sonnet-4-5" }] } : manifest);

test("an account the hub cannot renew alarms once a day, without its email or error text", async () => {
  using f = fixture();
  f.options.get = covered;
  const id = "claude-person@example.com";
  const expired = minutesAgo(f.options.now, 1290);
  f.options.accounts = [account("ok", f.options.now, 1), account(id, f.options.now, 1300, {
    priority: 100, status: "error", unavailable: true, requires_sign_in: true,
    status_message: "unauthorized (refresh token invalid)", access_token_expires_at: expired,
  })];
  const run = () => check({ ...f.routed, now: f.options.now });
  expect(await run()).toBe(1);
  expect(await run()).toBe(1);
  expect(f.alarm().match(/### /g)).toHaveLength(1);
  expect(f.alarm()).toContain("ACCOUNT NEEDS SIGN-IN: claude " + labelHash(id));
  expect(f.alarm()).toContain(expired.slice(0, 19));
  expect(f.alarm()).not.toMatch(/STALE|person@|refresh token/);
});

/** A token that ends at 06:51:20 Israel time on the first Friday after `from`, and a check at 02:56 that night. */
function fridayToken(from: Date) {
  const noon = new Date(from);
  noon.setUTCHours(12, 0, 0, 0);
  do noon.setUTCDate(noon.getUTCDate() + 1); while (noon.getUTCDay() !== 5);
  const day = noon.toISOString().slice(0, 10);
  // 06:51 in Israel is 04:51 UTC in winter and 03:51 UTC in summer.
  const end = ["T03:51:20Z", "T04:51:20Z"].map(time => new Date(day + time))
    .find(d => d.toLocaleTimeString("en-GB", { timeZone: "Asia/Jerusalem" }) === "06:51:20")!;
  // Counted back from the end: 02:56 does not exist on the Friday when Israel's clocks go forward.
  return { day, end: end.toISOString(), now: new Date(end.getTime() - (3 * 3600 + 55 * 60 + 20) * 1000) };
}
const friday = fridayToken(new Date());

test("a refused renewal with a live token says the account still works and until when, in Israel time", async () => {
  const utcHours = new Set<number>();
  // Every Friday of the coming year, so summer, winter and both clock changes are covered on any day this runs.
  for (let week = 0; week < 53; week++) {
    const { day, end, now } = fridayToken(new Date(Date.now() + week * 7 * 86_400_000));
    utcHours.add(new Date(end).getUTCHours());
    using f = fixture(now);
    f.options.get = covered;
    f.options.accounts = [account("a", f.options.now, 1, { requires_sign_in: true, access_token_expires_at: end })];
    expect(await check(f.routed)).toBe(1);
    expect(f.alarm()).toContain("ACCOUNT NEEDS SIGN-IN: claude " + labelHash("a") + "\n");
    expect(f.alarm()).toContain("The provider refused to renew this account's sign-in. Its sign-in still works until Friday 06:51 Israel time, then the account stops. Hub priority 50.");
    expect(f.alarm()).toContain("Only the owner can sign it in again, on the hub.");
    expect(f.alarm()).not.toContain("sends it no requests");
    expect(readFileSync(f.options.state + "/" + day, "utf8")).toBe("sign-in claude " + labelHash("a") + "\n");
  }
  expect([...utcHours].sort()).toEqual([3, 4]);
});

test.each([
  ["the token ended", { requires_sign_in: true, access_token_expires_at: friday.now.toISOString() }],
  ["no end known", { requires_sign_in: true }],
  ["an unreadable end", { requires_sign_in: true, access_token_expires_at: "soon" }],
  // The hub routes nothing to these, so a live token does not mean the account works.
  ["the hub reports a 401 on a live token", { requires_sign_in: true, status: "error", status_message: "401", access_token_expires_at: friday.end }],
  ["the hub reports another error on a live token", { requires_sign_in: true, status: "error", status_message: "upstream timeout", access_token_expires_at: friday.end }],
  ["the hub marks it unavailable on a live token", { requires_sign_in: true, unavailable: true, access_token_expires_at: friday.end }],
])("a refused account gets no requests: %s", async (_name, extra) => {
  using f = fixture(friday.now);
  f.options.get = covered;
  f.options.accounts = [account("a", f.options.now, 1, extra)];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("The provider refuses this account, so the hub sends it no requests. Hub priority 50.");
  expect(f.alarm()).not.toContain("still works");
});

test("a refused account alarms even when an older hub has no sign-in field", async () => {
  using f = fixture();
  f.options.get = covered;
  f.options.accounts = [account("bad", f.options.now, 1, { status: "error", status_message: "unauthorized" })];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT NEEDS SIGN-IN");
});

const evening = new Date(Date.UTC(new Date().getUTCFullYear(), 11, 31, 15, 37));
function heldAccounts(now: Date) {
  return [
    account("a", now, 1, { email: "someone@example.com", cooldowns: [
      refusal(now, 403, { retry_at: minutesAgo(now, -29), remaining_seconds: 1740 }),
    ] }),
    account("b", now, 1, { cooldowns: [{ scope: "credential", reason: "quota", retry_at: minutesAgo(now, -600) }] }),
    account("c", now, 1, { disabled: true }),
    account("d", now, 1, { provider: "codex" }),
  ];
}

test("an Opus refusal and a quota hold hide Opus until 18:06, once per hold", async () => {
  using f = fixture(evening);
  f.options.accounts = heldAccounts(evening);
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("CLAUDE HELD: claude-opus-5-6 until 18:06");
  expect(f.alarm()).toContain("someone@example.com (claude " + labelHash("a").slice(0, 4) + ") refused with HTTP 403 until 18:06");
  expect(f.alarm()).toContain("claude " + labelHash("b") + " used up until 03:37");
  expect(f.alarm()).toContain("The hub tries again by itself then.");
  expect(f.alarm()).not.toMatch(/MODEL GAP|catalog/);
  expect(f.lines.join(" ")).not.toContain("someone@example.com");
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm().match(/CLAUDE HELD/g)).toHaveLength(1);
  const later = new Date(minutesAgo(evening, -60));
  f.options.accounts = heldAccounts(later);
  expect(await check({ ...f.routed, now: later })).toBe(1);
  expect(f.alarm()).toContain("CLAUDE HELD: claude-opus-5-6 until 19:06");
});

test("a hold crossing Jerusalem midnight posts only once", async () => {
  const before = new Date(minutesAgo(evening, -382));
  using f = fixture(before);
  f.options.accounts = heldAccounts(before);
  expect(await check(f.routed)).toBe(1);
  expect(await check({ ...f.routed, now: new Date(minutesAgo(before, -2)) })).toBe(1);
  expect(f.alarm().match(/CLAUDE HELD/g)).toHaveLength(1);
});

test("a free account leaves the gap post and log unchanged at the retry boundary", async () => {
  using f = fixture(evening);
  f.options.accounts = [account("a", evening, 1, { cooldowns: [refusal(evening, 403, { retry_at: evening.toISOString() })] }),
    heldAccounts(evening)[1]!];
  expect(await check(f.routed)).toBe(1);
  const lines = ["latest " + tag, "installed " + older].map(s => s + " missing claude-opus-5-6");
  expect(f.lines).toEqual(["hub accounts ok", ...lines]);
  expect(f.alarm()).toBe(["", "### hub-modelcheck -> @orc @t3code-lead (17:37 IST) MODEL GAP: claude-opus-5-6",
    ...lines, "The hub refuses these models until its catalog lists them.", ""].join("\n"));
});

test("quota alone on every account leaves the model gap unchanged", async () => {
  using f = fixture(evening);
  const timer = { scope: "credential", retry_at: minutesAgo(evening, -60) };
  f.options.accounts = [
    account("a", evening, 1, { cooldowns: [{ ...timer, reason: "quota" }] }),
    account("b", evening, 1, { cooldowns: [{ ...timer, http_status: 429 }] }),
  ];
  expect(await check(f.routed)).toBe(1);
  const lines = ["latest " + tag, "installed " + older].map(s => s + " missing claude-opus-5-6");
  expect(f.lines).toEqual(["hub accounts ok", ...lines]);
  expect(f.alarm()).toBe(["", "### hub-modelcheck -> @orc @t3code-lead (17:37 IST) MODEL GAP: claude-opus-5-6",
    ...lines, "The hub refuses these models until its catalog lists them.", ""].join("\n"));
  expect(f.alarm()).not.toContain("CLAUDE HELD");
});

test("a held model stays out of a simultaneous gap and its nightly details", async () => {
  using f = fixture(evening);
  f.options.accounts = heldAccounts(evening);
  f.options.get = async url => Response.json(url.endsWith("/models") ? { data: [] } : manifest);
  expect(await check(f.routed)).toBe(1);
  const posts = f.alarm().split("### ");
  expect(posts.some(p => p.includes("CLAUDE HELD: claude-opus-5-6"))).toBe(true);
  const gap = posts.find(p => p.includes("MODEL GAP: claude-sonnet-4-5"));
  expect(gap).toContain("latest " + tag + " missing claude-sonnet-4-5");
  expect(gap).not.toContain("opus");
});

test("unreadable accounts leave a qualified model gap", async () => {
  using f = fixture(evening);
  const get = f.routed.get;
  expect(await check({ ...f.routed, get: async (url, headers) =>
    url.endsWith("/credentials") ? new Response("", { status: 500 }) : get(url, headers) })).toBe(2);
  expect(f.alarm()).toContain("MODEL GAP: claude-opus-5-6");
  expect(f.alarm()).toContain("Holds could not be checked.");
});

function refusal(now: Date, http_status: number, extra = {}) {
  return { scope: "model", model_key: "claude-opus-5-6", reason: "payment_required", http_status,
    retry_at: minutesAgo(now, -25), remaining_seconds: 1500, ...extra };
}

test.each([400, 402, 403])("an ordinary Claude model refused with HTTP %i alarms once without later success", async code => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now, cooldown = refusal(now, code);
  f.options.accounts = [account("a", now, 1, { last_inference_verified_at: minutesAgo(now, 6),
    email: "someone@example.com", cooldowns: [cooldown] })];
  expect(await check(f.routed)).toBe(1);
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm().match(/### /g)).toHaveLength(1);
  expect(f.alarm()).toContain("ACCOUNT MAY BE REFUSED: someone@example.com");
  expect(f.alarm()).toContain("HTTP " + code);
  expect(f.alarm()).toContain("claude-opus-5-6");
  expect(f.alarm()).toContain("may affect the whole account");
  expect(f.alarm()).toContain("A new sign-in may not fix this");
  expect(f.alarm()).toContain("billing");
});

test.each([[-690, 0], [4, 0], [6, 1]])("a refusal with an estimated age of %i minutes raises %i alarms", async (age, count) => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now;
  f.options.accounts = [account("a", now, 1, { cooldowns: [
    refusal(now, 403, { retry_at: minutesAgo(now, age - 30), remaining_seconds: (30 - age) * 60 }),
  ] })];
  expect(await check(f.routed)).toBe(count);
  if (!count) expect(f.alarm()).toBe("");
});

test("the alarm names models up to 48 characters and hides longer names", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now, limit = "claude-opus-".padEnd(48, "1");
  f.options.accounts = [account("a", now, 1, { cooldowns: [
    refusal(now, 402, { model_key: limit }), refusal(now, 403, { model_key: limit + "2" }),
  ] })];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain(limit + " (HTTP 402)");
  expect(f.alarm()).toContain("model (HTTP 403)");
  expect(f.alarm()).not.toContain(limit + "2");
});

test.each([
  ["Fable alone", { model_key: "claude-fable-5" }],
  ["unknown scope", { scope: "other" }],
  ["a Cloudflare challenge", { reason: "cloudflare_challenge" }],
  ["an expired timer", { retry_at: minutesAgo(new Date(), 1) }],
  ["an unreadable timer", { retry_at: "private detail" }],
  ["a different HTTP error", { http_status: 401 }],
])("no account refusal alarm for %s", async (_name, extra) => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now;
  f.options.accounts = [account("a", now, 1, { status: "error", status_message: "403 private detail",
    unavailable: true, cooldowns: [refusal(now, 403, extra)] })];
  expect(await check(f.routed)).toBe(0);
  expect(f.alarm()).toBe("");
});

test("a later served request, Codex or a disabled account rules out a refusal alarm", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now, cooldowns = [refusal(now, 403)];
  f.options.accounts = [account("a", now, 10, { cooldowns, last_inference_verified_at: minutesAgo(now, 4) }),
    account("b", now, 10, { cooldowns, provider: "codex" }), account("c", now, 10, { cooldowns, disabled: true })];
  expect(await check(f.routed)).toBe(0);
  expect(f.alarm()).toBe("");
});

test("several refusals share one alarm with the latest ordinary retry in Israel time", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now, latest = minutesAgo(now, -24);
  f.options.accounts = [account("a", now, 1, { cooldowns: [
    refusal(now, 402, { model_key: "claude-sonnet-4-5", retry_at: latest }),
    refusal(now, 403, { retry_at: minutesAgo(now, -22) }), refusal(now, 403, { model_key: "claude-fable-5" }),
  ] })];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm().match(/ACCOUNT MAY BE REFUSED/g)).toHaveLength(1);
  const since = new Date(minutesAgo(now, 6)).toLocaleString("en-GB", {
    timeZone: "Asia/Jerusalem", weekday: "long", hour: "2-digit", minute: "2-digit",
  });
  expect(f.alarm()).toContain("no verified completion since " + since + " Israel time");
  for (const item of ["claude-sonnet-4-5", "claude-opus-5-6", "HTTP 402", "HTTP 403",
    new Date(latest).toLocaleTimeString("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" }) + " Israel time"])
    expect(f.alarm()).toContain(item);
  expect(f.alarm()).not.toContain("fable");
});

test.each([
  ["explicit sign-in", { requires_sign_in: true }],
  ["older unauthorized status", { status: "error", status_message: "unauthorized" }],
  ["older 401 status", { status: "error", status_message: "401" }],
])("%s wins over model refusal and has a separate daily alarm", async (_name, fault) => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now, cooldowns = [refusal(now, 403)];
  f.options.accounts = [account("a", now, 1, { cooldowns, ...fault })];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT NEEDS SIGN-IN");
  expect(f.alarm()).toContain("scripts/signin");
  expect(f.alarm()).not.toContain("ACCOUNT MAY BE REFUSED");
  f.options.accounts = [account("a", now, 1, { cooldowns })];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT MAY BE REFUSED");
});

test("a credential timer also counts when there is no model state", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now;
  f.options.accounts = [account("a", now, 1, {
    cooldowns: [refusal(now, 403, { scope: "credential", model_key: undefined })],
  })];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT MAY BE REFUSED");
});

test("only the refused account alarms, even with stale readings, unsafe model and missing code", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now;
  f.options.accounts = [account("b", now, 1), account("a", now, 45, {
    status: "error", status_message: "private detail", cooldowns: [null, refusal(now, 403, {
      http_status: undefined, model_key: "claude-opus-5-6\nprivate model" })] })];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT MAY BE REFUSED: claude " + labelHash("a"));
  expect(f.alarm().match(/ACCOUNT /g)).toHaveLength(1);
  expect(f.alarm()).not.toContain(labelHash("b"));
  expect(f.alarm() + f.lines.join(" ")).not.toMatch(/private|HTTP undefined/);
});

test("an unreadable quota signal cannot hide sign-in or refusal alarms", () => {
  const now = new Date();
  const quota = { observed_at: minutesAgo(now, 45), signals: { bad: { toString: null } } };
  const bad = account("a", now, 45, { quota });
  const other = account("b", now, 1, { requires_sign_in: true });
  const result = troubles([bad, other], now.getTime(), new Set());
  expect(result.found.map(t => t.id)).toEqual(["sign-in claude " + labelHash("b")]);
  expect(result.malformed).toBe(1);
  const cooldowns = [{ reason: "payment_required", scope: "credential", retry_at: minutesAgo(now, -15) }];
  const same = troubles([{ ...bad, requires_sign_in: true }, account("c", now, 45, { quota, cooldowns })],
    now.getTime(), new Set());
  expect(same.found.map(t => t.id)).toEqual(["sign-in claude " + labelHash("a"), "refused claude " + labelHash("c")]);
  expect(same.malformed).toBe(2);
});

test("a quota reading over a minute ahead falls back to adoption and the stored week", () => {
  const now = new Date();
  const a = (ahead: number) => account("a", now, -ahead, { adopted_at: minutesAgo(now, 90) });
  const b = account("b", now, 1);
  const checkAge = (ahead: number, full = new Set<string>()) => troubles([a(ahead), b], now.getTime(), full).found;
  const tomorrow = 24 * 60;
  const stale = checkAge(tomorrow);
  expect(stale.map(t => t.id)).toEqual(["stale claude " + labelHash("a")]);
  expect(stale[0]!.details[0]).toContain("No reading for 90 minutes");
  expect(checkAge(tomorrow, new Set([labelHash("a")]))).toHaveLength(0);
  expect(checkAge(0.5)).toHaveLength(0);
  expect(checkAge(1)).toHaveLength(0);
  expect(troubles([a(0.5), account("b", now, 45)], now.getTime(), new Set()).found).toHaveLength(1);
});

test("a stale account alarms only past 30 minutes and while another Claude account is being read", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now;
  const run = async (...accounts: object[]) => { f.options.accounts = accounts; return check(f.routed); };
  expect(await run(account("a", now, 29), account("b", now, 1))).toBe(0);
  expect(await run(account("a", now, 300), account("b", now, 300))).toBe(0);
  expect(await run(account("a", now, 300, { disabled: true }), account("b", now, 1))).toBe(0);
  expect(await run(account("a", now, 300, { provider: "codex" }), account("b", now, 1))).toBe(0);
  expect(f.alarm()).toBe("");
  expect(await run(account("a", now, 31), account("b", now, 1))).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT STALE: claude " + labelHash("a"));
});

test("a silent account whose week is used up is not stale until its reset passes", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now;
  const week = (status: string, used: string, resetIn: number | null) => ({ quota: { observed_at: minutesAgo(now, 45), signals: {
    "Anthropic-Ratelimit-Unified-7d-Status": status, "Anthropic-Ratelimit-Unified-7d-Utilization": used,
    ...(resetIn === null ? {} : { "Anthropic-Ratelimit-Unified-7d-Reset": String(Math.floor(now.getTime() / 1000) + resetIn * 60) }),
  } } });
  const run = async (extra: object) => { f.options.accounts = [account("a", now, 45, extra), account("b", now, 1)]; return check(f.routed); };
  expect(await run(week("rejected", "1", 600))).toBe(0);
  expect(await run(week("allowed_warning", "1.0", 600))).toBe(0);
  expect(f.alarm()).toBe("");
  expect(await run(week("rejected", "1", -1))).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT STALE: claude " + labelHash("a"));
  // Room left in the week, or no reset to wait for, is still a real silence.
  expect(await run(week("allowed", "0.98", 600))).toBe(1);
  expect(await run(week("rejected", "1", null))).toBe(1);
  // A full week never hides a refused sign-in.
  expect(await run({ ...week("rejected", "1", 600), requires_sign_in: true })).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT NEEDS SIGN-IN: claude " + labelHash("a"));
});

// The hub keeps the last served reading, so a used-up week reads 0.99 allowed_warning and never rejected.
test.each([
  ["99% used, reset ahead", "0.99", 2 * 86_400, 0],
  ["99% used, reset passed", "0.99", -60, 1],
  ["98% used, reset ahead", "0.98", 2 * 86_400, 1],
])("a silent account at its last served reading: %s", async (_name, used, resetIn, alarms) => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now;
  const reset = String(Math.floor(now.getTime() / 1000) + resetIn);
  f.options.accounts = [account("a", now, 31, { quota: { observed_at: minutesAgo(now, 31), signals: {
    "anthropic-ratelimit-unified-7d-status": "allowed_warning",
    "anthropic-ratelimit-unified-7d-utilization": used,
    "anthropic-ratelimit-unified-7d-reset": reset,
    "anthropic-ratelimit-unified-representative-claim": "seven_day",
    "anthropic-ratelimit-unified-status": "allowed_warning",
    "anthropic-ratelimit-unified-reset": reset,
  } } }), account("b", now, 1)];
  expect(await check(f.routed)).toBe(alarms);
  expect(f.alarm().includes("ACCOUNT STALE: claude " + labelHash("a"))).toBe(alarms === 1);
});

// After a restart the hub has no reading until it serves the account again.
const HOUR = 3_600_000;
const storedWeek = (now: Date, extra: object = {}, index = "a") => JSON.stringify({
  baseline: { [index]: { auth_index: index } },
  recovery: { [index]: { index, meters: { weekly: {
    utilization: 1, reset: now.getTime() + HOUR, observedAt: now.getTime() - 5 * HOUR, source: "usage", ...extra } } } },
});
test.each<[string, (now: Date) => string | undefined, number]>([
  ["full, reset ahead", now => storedWeek(now), 0],
  ["99% used, reset ahead", now => storedWeek(now, { utilization: 0.99 }), 0],
  ["full, written just after this check started", now => storedWeek(now, { observedAt: now.getTime() + 5_000 }), 0],
  ["full, reset passed", now => storedWeek(now, { reset: now.getTime() - 60_000 }), 1],
  ["full, reset right now", now => storedWeek(now, { reset: now.getTime() }), 1],
  ["98% used, reset ahead", now => storedWeek(now, { utilization: 0.98 }), 1],
  ["another account's full week", now => storedWeek(now, {}, "c"), 1],
  ["no stored file", () => undefined, 1],
  ["a broken stored file", () => "{", 1],
])("an account the hub has no reading for uses our stored week: %s", async (_name, stored, alarms) => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now, text = stored(now);
  if (text !== undefined) writeFileSync(f.options.stored, text);
  f.options.accounts = [account("a", now, 0, { quota: null, adopted_at: minutesAgo(now, 198) }), account("b", now, 1)];
  expect(await check(f.routed)).toBe(alarms);
  expect(f.alarm().includes("ACCOUNT STALE: claude " + labelHash("a"))).toBe(alarms === 1);
});

const savedLog = (f: ReturnType<typeof fixture>) => f.lines.filter(line => line.startsWith("Saved account readings"));
test.each([
  [undefined, undefined],
  ["directory", "could not read the file"],
  ["{someone@example.com", "invalid JSON"],
  ["[]", "unexpected file structure"],
  ['{"baseline":{},"recovery":[]}', "unexpected file structure"],
] as const)("saved readings log only the reason once: %s", async (text, reason) => {
  using f = fixture();
  f.options.get = covered;
  if (text === "directory") f.routed.stored = f.options.state;
  else if (text !== undefined) writeFileSync(f.options.stored, text);
  expect(await check(f.routed)).toBe(0);
  expect(f.alarm()).toBe("");
  expect(savedLog(f)).toEqual(reason ? ["Saved account readings: " + reason] : []);
});

test.each([{ answeredAt: "bad" }, { meters: { weekly: { utilization: 1 } } }])(
  "saved readings report a malformed field without hiding a stale account: %j", async fields => {
    using f = fixture();
    const saved = { baseline: { a: { auth_index: "a" } }, recovery: { a: { index: "a", ...fields } } };
    expect(await quiet(f, JSON.stringify(saved), { quota: null })).toBe(1);
    expect(savedLog(f)).toEqual(["Saved account readings: skipped invalid data in one or more entries"]);
  });

test("saved readings keep a full week and a recent answer beside a broken entry", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now, saved = JSON.parse(storedWeek(now));
  saved.recovery.a.answeredAt = "bad";
  saved.baseline.c = { auth_index: "c" };
  saved.recovery.c = { index: "c", answeredAt: now.getTime(), idle: { unused: {} } };
  saved.baseline.d = { auth_index: "d" };
  saved.recovery.d = { index: "d", meters: { weekly: { utilization: 1 } }, answeredAt: "bad" };
  writeFileSync(f.options.stored, JSON.stringify(saved));
  f.options.accounts = [account("a", now, 0, { quota: null }), account("b", now, 1, { priority: 100 }),
    account("c", now, 90), account("d", now, 0, { quota: null })];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT STALE: claude " + labelHash("d"));
  for (const id of ["a", "c"]) expect(f.alarm()).not.toContain(labelHash(id));
  expect(savedLog(f)).toEqual(["Saved account readings: skipped invalid data in one or more entries"]);
});

test("saved readings silently skip a removed account and an old index without hiding stale accounts", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now, saved = JSON.parse(storedWeek(now));
  saved.recovery.c = { ...saved.recovery.a, index: "c", answeredAt: now.getTime() };
  saved.baseline.d = { auth_index: "d" };
  saved.recovery.d = { ...saved.recovery.a, index: "old", answeredAt: now.getTime() };
  writeFileSync(f.options.stored, JSON.stringify(saved));
  f.options.accounts = [account("b", now, 1, { priority: 100 }),
    ...["a", "c", "d"].map(id => account(id, now, 0, { quota: null }))];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).not.toContain(labelHash("a"));
  for (const id of ["c", "d"]) expect(f.alarm()).toContain("ACCOUNT STALE: claude " + labelHash(id));
  expect(savedLog(f)).toEqual([]);
});

test("saved readings reject a recovery list even when its positions match account IDs", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now, saved = JSON.parse(storedWeek(now, {}, "0"));
  saved.recovery = [saved.recovery[0]];
  writeFileSync(f.options.stored, JSON.stringify(saved));
  f.options.accounts = [account("0", now, 0, { quota: null }), account("b", now, 1)];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT STALE: claude " + labelHash("0"));
});

test("the hub's own reading wins over the stored week", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now;
  writeFileSync(f.options.stored, storedWeek(now));
  f.options.accounts = [account("a", now, 45), account("b", now, 1)];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT STALE: claude " + labelHash("a"));
});

// The controller asks the provider about "a" and saves the answer; the other account is the one steering keeps on top.
const MIN = 60_000;
const later = (now: Date) => new Date(now.getTime() + 48 * HOUR).toISOString();
/** What the provider answers about an account that has not been used since its reset: some windows have no reset time yet. */
const answers: Record<string, (now: Date) => object> = {
  "every window has a reset time": (now: Date) => ({ five_hour: null, limits: [{ kind: "weekly_all", percent: 0, resets_at: later(now), scope: null }] }),
  "the week has not started": () => ({ five_hour: null, limits: [
    { kind: "session", percent: 0, resets_at: null, scope: null }, { kind: "weekly_all", percent: 0, resets_at: null, scope: null }] }),
  "only the session has not started": (now: Date) => ({ five_hour: null, limits: [
    { kind: "session", percent: 0, resets_at: null, scope: null }, { kind: "weekly_all", percent: 7, resets_at: later(now), scope: null }] }),
};
type Read = { ago: number; body?: object; status?: number; cut?: boolean };
/** The state file the real controller leaves after these reads of account "a"; `cut` stops it while the read is still out. */
async function controllerState(now: Date, reads: Read[], seen: Partial<Observation> = {}, before = JSON.stringify(state())) {
  const s: ReturnType<typeof state> = JSON.parse(before);
  let saved = "", time = 0;
  const c = { ...observed("a"), provider: "claude", account_type: "oauth", quota: undefined, model_quotas: undefined, ...seen } as Observation;
  for (const { ago, body, status = 200, cut } of reads) {
    time = now.getTime() - ago * MIN;
    let atRequest = "";
    await reconcile(s, { observations: async () => [structuredClone(c)], request: async () => {
      atRequest = saved;
      return { status_code: status, body: JSON.stringify(body ?? {}) };
    } }, () => { saved = JSON.stringify(s); }, () => time);
    expect(atRequest).not.toBe("");
    if (cut) return atRequest;
  }
  return saved;
}
const fresh = (now: Date) => answers["every window has a reset time"](now);
async function quiet(f: ReturnType<typeof fixture>, stored: string | undefined, a: object = {}, b: object = {}) {
  f.options.get = covered;
  const now = f.options.now;
  if (stored !== undefined) writeFileSync(f.options.stored, stored);
  f.options.accounts = [account("a", now, 615, { email: person, ...a }), account("b", now, 1, { priority: 100, ...b })];
  const code = await check(f.routed);
  expect(f.alarm().includes("ACCOUNT STALE: " + person)).toBe(code === 1);
  return code;
}

test.each(Object.entries(answers))("a healthy account that only waits its turn is not stale: %s", async (_name, body) => {
  using f = fixture();
  const now = f.options.now;
  expect(await quiet(f, await controllerState(now, [{ ago: 9, body: body(now) }, { ago: 4, body: body(now) }]))).toBe(0);
  expect(f.alarm()).toBe("");
});

test("a check that meets the controller in the middle of its next read goes by the last answer", async () => {
  for (const body of Object.values(answers)) {
    using f = fixture();
    const now = f.options.now;
    expect(await quiet(f, await controllerState(now, [{ ago: 5.5, body: body(now) }, { ago: 0, cut: true }]))).toBe(0);
  }
});

test.each<[string, (now: Date) => Promise<string | undefined>]>([
  ["no stored file", async () => undefined],
  ["a broken stored file", async () => "{"],
  ["no answer in the stored file yet", now => controllerState(now, [{ ago: 0, cut: true }])],
  ["the last answer is more than two reads old", now => controllerState(now, [{ ago: 11, body: fresh(now) }])],
  ["an old answer without a started window", now => controllerState(now, [{ ago: 11, body: answers["the week has not started"](now) }])],
  ["the last read was refused", now => controllerState(now, [{ ago: 8, body: fresh(now) }, { ago: 2, status: 401 }])],
  ["the last read was refused, after an answer without a started window",
    now => controllerState(now, [{ ago: 8, body: answers["the week has not started"](now) }, { ago: 2, status: 401 }])],
  ["the last answer could not be understood", now => controllerState(now, [{ ago: 2, body: { limits: "?" } }])],
  // The last finished read decides, also while the next one is out or was cut off.
  ...Object.entries(answers).flatMap(([name, body]): [string, (now: Date) => Promise<string>][] => [
    [`answered, refused, and the next read is out: ${name}`,
      now => controllerState(now, [{ ago: 9, body: body(now) }, { ago: 4, status: 401 }, { ago: -1, cut: true }])],
    [`answered, refused, and two reads cut off: ${name}`,
      now => controllerState(now, [{ ago: 9.9, body: body(now) }, { ago: 4.8, status: 401 }, { ago: -0.3, cut: true }])
        .then(saved => controllerState(now, [{ ago: -5.4, cut: true }], {}, saved))],
  ]),
  ["saved by an older controller, which did not note the answer",
    async now => (await controllerState(now, [{ ago: 2, body: fresh(now) }])).replace(/,?"answeredAt":\d+/, "")],
  ["an answer dated in the future", now => controllerState(now, [{ ago: -10, body: fresh(now) }])],
  ["the answer is about another account", async now => (await controllerState(now, [{ ago: 2, body: fresh(now) }])).replaceAll('"a"', '"c"')],
  ["the answer is about an earlier sign-in", async now => (await controllerState(now, [{ ago: 2, body: fresh(now) }])).replace('"index":"a"', '"index":"old"')],
])("a waiting account without a recent answer from the provider still alarms: %s", async (_name, stored) => {
  using f = fixture();
  expect(await quiet(f, await stored(f.options.now))).toBe(1);
});

const inAnHour = new Date(Date.now() + HOUR).toISOString();
const limited = { status: "error", status_message: "rate_limit_error: limit reached" };
const cooling = { cooldowns: [{ scope: "credential", reason: "quota", retry_at: inAnHour }] };
test.each<[string, object, object]>([
  ["the quiet one is the one steering prefers", { priority: 100 }, { priority: 50 }],
  ["steering prefers neither", {}, { priority: 50 }],
  ["the hub gives no priorities", { priority: null }, { priority: undefined }],
  ["the preferred one is in error", {}, limited],
  ["the preferred one is unavailable", {}, { unavailable: true }],
  ["the preferred one is cooling down", {}, cooling],
  // The controller goes on reading these, so a recent answer alone would hide that the hub cannot use them.
  ["the quiet one is refused for its limit", limited, {}],
  ["the quiet one is unavailable", { unavailable: true }, {}],
  ["the quiet one is cooling down", cooling, {}],
])("a waiting account with a recent answer still alarms: %s", async (_name, a, b) => {
  using f = fixture();
  const now = f.options.now;
  expect(await quiet(f, await controllerState(now, [{ ago: 2, body: fresh(now) }], a), a, b)).toBe(1);
});

test.each<[string, boolean, string | number | undefined, number]>([
  ["invalid on the quiet account", false, "invalid", 1],
  ["invalid on the busy peer", true, "invalid", 1],
  ["missing", false, undefined, 1],
  ["in the past", false, 2, 0],
  ["in the future", false, -2, 1],
])("a cooldown with 120 seconds left and a retry date %s", async (_name, peer, retry, alarms) => {
  using f = fixture();
  const now = f.options.now;
  const retry_at = typeof retry === "number" ? minutesAgo(now, retry) : retry;
  const blocked = { cooldowns: [{ scope: "credential", remaining_seconds: 120, retry_at }] };
  const a = peer ? {} : blocked;
  const stored = await controllerState(now, [{ ago: 2, body: fresh(now) }], a);
  expect(await quiet(f, stored, a, peer ? blocked : {})).toBe(alarms);
});

test("a preferred account that is not a Claude subscription, or not used right now, excuses nobody", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now;
  writeFileSync(f.options.stored, await controllerState(now, [{ ago: 2, body: fresh(now) }]));
  const run = (...others: object[]) => { f.options.accounts = [account("a", now, 45), account("b", now, 1), ...others]; return check(f.routed); };
  expect(await run(account("c", now, 6, { priority: 100 }))).toBe(1);
  expect(await run(account("c", now, 1, { priority: 100, disabled: true }))).toBe(1);
  expect(await run(account("c", now, 1, { priority: 100, provider: "codex" }))).toBe(1);
  expect(await run(account("c", now, 1, { priority: 100 }))).toBe(0);
});

/** The hub as the controller's own plan leaves it, with the quiet account "a" below "b". */
function planned(split: "fable-on-a" | "reset-first") {
  const s = { ...state(), mode: "partition" as const, fableSplit: split, fableAccount: "b" };
  const seen = (id: string, days: number) => {
    const c = observed(id);
    c.quota!.signals!["Anthropic-Ratelimit-Unified-7d-Reset"] = String(Math.floor(Date.now() / 1000) + days * 86_400);
    return c;
  };
  const { desired, applied } = plan(s, [seen("a", 6), seen("b", 2)]);
  expect(applied).toBe("ON");
  expect([desired.a!.priority, desired.b!.priority]).toEqual([50, 100]);
  return Object.fromEntries(["a", "b"].map(id => [id, allowed(models, desired[id]!)]));
}
const [fable, ...ordinary] = models as [string, ...string[]];
test.each<[string, () => Record<string, unknown>, number]>([
  ["the plan sends every model to the preferred one", () => planned("reset-first"), 0],
  ["the plan keeps the preferred one for Fable, so the quiet one must serve the rest", () => planned("fable-on-a"), 1],
  ["Fable is excluded by hand on the preferred one", () => ({ b: ordinary }), 1],
  ["one model is missing on the preferred one", () => ({ b: models.slice(0, -1) }), 1],
  ["the quiet one is only there for what the preferred one serves too", () => ({ a: ordinary }), 0],
  ["Fable is excluded by hand on both", () => ({ a: ordinary, b: ordinary }), 0],
  ["they share no model", () => ({ a: ordinary, b: [fable] }), 1],
  ["the preferred one's models cannot be read", () => ({ b: undefined }), 1],
  ["the quiet one's models cannot be read", () => ({ a: undefined }), 1],
  ["the quiet one has no models at all", () => ({ a: [] }), 1],
  ["a list of models that makes no sense", () => ({ a: [fable, 5], b: [fable, 5] }), 1],
  ["a model without a name", () => ({ a: [" "], b: [...models, " "] }), 1],
  ["an answer without a list of models", () => ({ a: { 0: fable } }), 1],
])("a higher priority excuses a quiet account only for the models it serves itself: %s", async (_name, catalogs, alarms) => {
  using f = fixture();
  const now = f.options.now;
  f.options.catalogs = catalogs();
  expect(await quiet(f, await controllerState(now, [{ ago: 2, body: fresh(now) }]))).toBe(alarms);
  expect(f.lines.join("") + f.alarm()).not.toContain(mgmt);
  expect(f.alarm()).not.toContain("UNREADABLE");
});

test.each<[string, object]>([
  ["a cooldown that is nothing", { cooldowns: [null] }],
  ["cooldowns that are no list", { cooldowns: { scope: "credential" } }],
  ["a cooldown with a number for its end", { cooldowns: [{ scope: "credential", retry_at: 5 }] }],
  ["a status that is no text", { status: 5 }],
  ["a retry time that is no text", { next_retry_after: {} }],
])("one account with %s counts as not healthy and hides no other alarm", async (_name, bad) => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now;
  const run = async (a: object, b: object) => {
    f.options.accounts = [account("a", now, 615, { email: person, ...a }), account("b", now, 1, { priority: 100, ...b }),
      account("in", now, 1, { requires_sign_in: true })];
    return check(f.routed);
  };
  writeFileSync(f.options.stored, await controllerState(now, [{ ago: 2, body: fresh(now) }]));
  expect(await run({}, {})).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT NEEDS SIGN-IN: claude " + labelHash("in"));
  expect(f.alarm()).not.toContain("STALE");
  for (const [a, b] of [[bad, {}], [{}, bad]] as const) {
    f.lines.length = 0;
    expect(await run(a, b)).toBe(1);
    expect(f.lines.join("\n")).toContain("ACCOUNT STALE: " + person);
    expect(f.lines.join("\n")).toContain("ACCOUNT NEEDS SIGN-IN: claude " + labelHash("in"));
  }
});

test("a waiting account that needs a sign-in keeps its own alarm", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now;
  writeFileSync(f.options.stored, await controllerState(now, [{ ago: 2, body: fresh(now) }]));
  f.options.accounts = [account("a", now, 615, { email: person, requires_sign_in: true }), account("b", now, 1, { priority: 100 })];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT NEEDS SIGN-IN: " + person);
  expect(f.alarm()).not.toContain("STALE");
});

test("unreadable accounts alarm without echoing the management key", async () => {
  using f = fixture();
  f.options.get = covered;
  f.routed.get = async url => url.endsWith("/credentials") ? new Response(mgmt, { status: 500 }) : covered(url);
  expect(await check(f.routed)).toBe(2);
  expect(f.alarm()).toContain("the hub's accounts");
  expect(f.lines.join("") + f.alarm()).not.toContain(mgmt);
});

test("one malformed account is reported without hiding the others", async () => {
  using f = fixture();
  f.options.get = covered;
  f.options.accounts = [account("bad", f.options.now, 1, { requires_sign_in: true }), null as never, { id: 5 },
    account("odd", f.options.now, 1, { status: "error", status_message: { toString: null } })];
  expect(await check(f.routed)).toBe(2);
  expect(f.alarm()).toContain("ACCOUNT NEEDS SIGN-IN: claude " + labelHash("bad"));
  expect(f.alarm()).toContain("Could not read the hub's accounts");
});

test("an unknown provider name is never copied out", async () => {
  using f = fixture();
  f.options.get = covered;
  f.options.accounts = [account("bad", f.options.now, 1, { provider: "secretvalue", requires_sign_in: true })];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT NEEDS SIGN-IN: other " + labelHash("bad"));
  expect(f.lines.join("") + f.alarm()).not.toContain("secretvalue");
});

test("a missing reading counts from when the hub loaded the account, and a future one is not activity", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now;
  const run = async (...accounts: object[]) => { f.options.accounts = accounts; return check(f.routed); };
  expect(await run(account("a", now, 120), account("b", now, -60))).toBe(0);
  expect(await run(account("a", now, 120), account("b", now, -1))).toBe(0);
  expect(await run(account("a", now, 0, { quota: null, adopted_at: minutesAgo(now, 10) }), account("b", now, 1))).toBe(0);
  expect(await run(account("a", now, 0, { quota: null, adopted_at: minutesAgo(now, 60) }), account("b", now, 1))).toBe(1);
  expect(f.alarm()).toContain("No reading for 60 minutes");
  expect(await run(account("c", now, 0, { quota: null }), account("b", now, 1))).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT STALE: claude " + labelHash("c"));
});

test("a source that becomes unreadable later the same day still alarms", async () => {
  using f = fixture();
  f.options.get = covered;
  f.routed.get = async url => url.endsWith("/credentials") ? new Response("", { status: 500 }) : covered(url);
  expect(await check(f.routed)).toBe(2);
  f.routed.get = async url => url.startsWith(f.options.target.hubUrl) ? new Response("", { status: 500 }) : covered(url);
  expect(await check(f.routed)).toBe(2);
  expect(await check(f.routed)).toBe(2);
  expect(f.alarm().match(/### /g)).toHaveLength(2);
  expect(f.alarm()).toContain("the hub's model list");
});

const person = "someone@example.com";
const command = "~/Gits/tokenlayer/scripts/signin ";
const short = (id: string) => labelHash(id).slice(0, 4);

test("both account alarms name the email, with the short ID in brackets", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now;
  f.options.accounts = [account("in", now, 1, { email: person, requires_sign_in: true }),
    account("quiet", now, 45, { email: "other@example.com" }), account("ok", now, 1)];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT NEEDS SIGN-IN: " + person + " (claude " + short("in") + ")\n");
  expect(f.alarm()).toContain("ACCOUNT STALE: other@example.com (claude " + short("quiet") + ")\n");
  // Only the account that needs a sign-in gets the command, and it is that account's own.
  expect(f.alarm().match(/scripts\/signin.*/g)).toEqual(["scripts/signin " + person]);
  expect(f.alarm()).toContain("\nRun: " + command + person + "\n");
  expect(f.alarm()).toContain("`claude auth login`, which T3 suggests, does not fix it.");
});

test("an alarm posted before the email was named is not posted again, and a mended account posts nothing", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now;
  const day = now.toLocaleDateString("sv-SE", { timeZone: "Asia/Jerusalem" });
  const posted = "sign-in claude " + labelHash("in") + "\nstale claude " + labelHash("quiet") + "\n";
  writeFileSync(f.options.state + "/" + day, posted);
  f.options.accounts = [account("in", now, 1, { email: person, requires_sign_in: true }), account("quiet", now, 45, { email: person }), account("ok", now, 1)];
  expect(await check(f.routed)).toBe(1);
  expect(f.lines.join("\n")).toContain("ACCOUNT STALE: " + person);
  f.options.accounts = [account("in", now, 1, { email: person }), account("ok", now, 1)];
  expect(await check(f.routed)).toBe(0);
  expect(f.alarm()).toBe("");
  expect(readFileSync(f.options.state + "/" + day, "utf8")).toBe(posted);
});

const odd: [string, unknown][] = [
  ["missing", undefined], ["empty", ""], ["not text", { toString: null }], ["over-long", "a".repeat(250) + "@example.com"],
  ["a newline", "some\none@example.com"], ["a trailing newline", person + "\n"], ["an angle bracket", "<b@example.com"], ["spaces", "some one@example.com"],
  ["no domain", "someone@localhost"], ["shell text", "$(id)@example.com"], ["a second command", "a;id@example.com"], ["an option", "--from-m4@example.com"], ["an escape code", "\u001b[2Ja@example.com"],
];
test("the dashboard's own address check gives the same verdict as ours", async () => {
  for (const [name, email] of [...odd, ["plain", person] as const]) {
    const shown = await readVendorIdentity("codex", "0".repeat(32), async () => ({ exitCode: 0, stdout: JSON.stringify({ email }), stderr: "" }));
    expect([name, plainEmail(email)]).toEqual([name, shown !== null]);
  }
});

test.each(odd)("an unusable email falls back to today's name and the short ID: %s", async (_name, email) => {
  using f = fixture();
  f.options.get = covered;
  f.options.accounts = [account("in", f.options.now, 1, { email, requires_sign_in: true })];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT NEEDS SIGN-IN: claude " + labelHash("in") + "\n");
  expect(f.alarm()).toContain("\nRun: " + command + short("in") + "\n");
  expect(f.alarm()).not.toContain("example.com");
  // What modelcheck.log gets: writeOut passes every line through sanitizeOutput.
  expect(sanitizeOutput(f.lines.join("\n"))).not.toContain("@");
});

test("a domain the log's redactor would leave readable is never named", () => {
  for (const domain of ["exa_mple.com", "example.c1"]) expect([domain, accountDomain.test(domain)]).toEqual([domain, false]);
  for (const domain of ["example.com", "sub.example.com", "x-1.y2.example.com"]) expect([domain, accountDomain.test(domain)]).toEqual([domain, true]);
});

test("a named address reaches the inbox and never the log", async () => {
  using f = fixture();
  f.options.get = covered;
  const named = ["someone@example.com", "SOMEONE@example.com", "someone@mail.example"];
  f.options.accounts = named.map((email, i) => account("n" + i, f.options.now, 1, { email, requires_sign_in: true }));
  expect(await check(f.routed)).toBe(1);
  for (const email of named) expect(f.alarm()).toContain("ACCOUNT NEEDS SIGN-IN: " + email + " (claude ");
  const log = sanitizeOutput(f.lines.join("\n"));
  expect(log.match(/ACCOUNT NEEDS SIGN-IN: \[redacted\] \(claude /g)).toHaveLength(3);
  expect(log).not.toContain("@");
});

test("the command fits one account only: a shared email or a shared short ID is never offered", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now, bad = { requires_sign_in: true };
  f.options.accounts = [account("in", now, 1, { ...bad, email: person }), account("twin", now, 1, { email: person.toUpperCase() })];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("\nRun: " + command + short("in") + "\n");
  // Two ids whose labels start with the same four characters.
  const seen = new Map<string, string>();
  let pair: string[] = [];
  for (let i = 0; !pair.length; i++) { const id = "c" + i, s = short(id); if (seen.has(s)) pair = [seen.get(s)!, id]; seen.set(s, id); }
  f.options.accounts = [account(pair[0]!, now, 1, bad), account(pair[1]!, now, 1)];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("\nRun: " + command + labelHash(pair[0]!) + "\n");
});

test.each([["missing", undefined], ["null", null], ["empty", ""], ["blank", " "]])(
  "an account the hub lists without an index gets no command, but the lead's name: %s", async (_name, auth_index) => {
    using f = fixture();
    f.options.get = covered;
    f.options.accounts = [account("in", f.options.now, 1, { auth_index, email: person, requires_sign_in: true })];
    expect(await check(f.routed)).toBe(1);
    expect(f.alarm()).toContain("ACCOUNT NEEDS SIGN-IN: " + person + " (claude ");
    expect(f.alarm()).toContain("\nThe sign-in command cannot sign this account in: the hub lists it without an index. The tokenlayer lead must look at it.\n");
    expect(f.alarm()).not.toMatch(/scripts\/signin|Only the owner/);
  });

test("only Claude accounts get the command, and only the named email gets past the redactor", async () => {
  using f = fixture();
  f.options.get = covered;
  const now = f.options.now;
  f.options.accounts = [account("x", now, 1, { provider: "codex", email: person, requires_sign_in: true, status_message: "for hidden@example.com" })];
  expect(await check(f.routed)).toBe(1);
  expect(f.alarm()).toContain("ACCOUNT NEEDS SIGN-IN: " + person + " (codex " + short("x") + ")\n");
  expect(f.alarm()).toContain("Only the owner can sign it in again, on the hub.");
  expect(f.alarm()).not.toMatch(/scripts\/signin|auth login|hidden@/);
});
