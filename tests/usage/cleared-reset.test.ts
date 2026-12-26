// The provider resets an account early and the controller clears the hub's hold. The hub keeps its last header, "rejected,
// 100%", until the next request. Neither the page nor the usage file may go on calling that account used up.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHandler } from "../../src/dashboard/server";
import { currentQuota, drainRank, type Observation, type State } from "../../src/fable/core";
import { reconcile } from "../../src/fable/recovery";
import { labelHash } from "../../src/lib/hash";
import { models, observed, state } from "../fable/fixtures";

const HOUR = 3_600_000, FABLE = models[0]!;
const iso = (at: number) => new Date(at).toISOString();
const root = mkdtempSync(tmpdir() + "/cleared-reset-");
let writer = "";
beforeAll(async () => {
  const built = await Bun.build({ entrypoints: ["src/usage/main.ts"], target: "bun", outdir: root + "/bundle" });
  expect(built.success).toBe(true);
  writer = built.outputs[0]!.path;
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const header = (window: "7d" | "7d_oi", used: number, reset: number, at: number, status = used >= 1 ? "rejected" : "allowed") => ({
  observed_at: iso(at), signals: { [`Anthropic-Ratelimit-Unified-${window}-Utilization`]: String(used),
    [`Anthropic-Ratelimit-Unified-${window}-Status`]: status, [`Anthropic-Ratelimit-Unified-${window}-Reset`]: String(Math.floor(reset / 1000)) } });
type Limit = { kind: string; percent: number; resets_at: string | null; scope?: unknown };
const fableScope = { model: { display_name: "Fable" } };

/** Account a is used up and held, b is used up too. One controller pass with this usage answer for a, then the hub as it is. */
async function pass(answer: (now: number) => Limit[] | null, o: { clears?: boolean; before?: (a: Observation, now: number) => void; seen?: number } = {}) {
  const now = Date.now(), reset = now + 24 * HOUR, seen = now - (o.seen ?? 6 * HOUR);
  const s: State = { ...state(), mode: "off", applied: "OFF" };
  const obs = [observed("a"), observed("b")] as Observation[];
  for (const c of obs) Object.assign(c, { provider: "claude", account_type: "oauth", quota: header("7d", 1, reset, seen),
    model_quotas: { [FABLE]: header("7d_oi", 1, reset, seen) } });
  const [a, b] = obs as [Observation, Observation];
  a.priority = 100; b.priority = 50;
  a.cooldowns = [{ scope: "credential", reason: "quota", retry_at: iso(reset) }] as Observation["cooldowns"];
  o.before?.(a, now);
  let posts = 0;
  await reconcile(s, { observations: async () => structuredClone(obs), request: async (_, path, body) => {
    const index = (body as { auth_index: string }).auth_index;
    if (path === "/routing/cooldown/reset") { posts++; if (o.clears !== false) a.cooldowns = []; return {}; }
    const limits = index === "a" ? answer(now) : [{ kind: "weekly_all", percent: 100, resets_at: iso(reset) }];
    return { status_code: 200, body: JSON.stringify(limits ? { five_hour: null, limits }
      : { five_hour: null, seven_day: { utilization: 5, resets_at: iso(reset) } }) };
  } }, () => {});
  return { s, obs, a, b, now, reset, posts, result: s.recovery!.a!.result };
}
type Pass = Awaited<ReturnType<typeof pass>>;

async function page(p: Pass) {
  const path = root + `/state-${crypto.randomUUID()}.json`;
  writeFileSync(path, JSON.stringify(p.s));
  const handle = createHandler({ logins: ["owner"], origin: "https://dash.test", secret: "s", path, events: root + "/events.jsonl",
    hub: { observations: async () => structuredClone(p.obs), catalog: async () => [...models] } as any,
    m4: async () => ({ state: "missing", usage: null, fetched_at: null }), vendorSnapshot: async () => ({ error: "none" }) as any,
    handReading: () => null as any, agyQuota: () => null as any, forecastScores: () => ({ error: "none" }) as any, t3Threads: () => null, m4Threads: (() => null) as any,
    ch: { queryJSON: async (sql: string) => {
      const at = Date.now(), old = p.now - 6 * HOUR;
      if (sql.includes(" AS available")) return ["a", "b"].map(id => ({ credential: labelHash(id), meter: "weekly",
        at: p.now - 5 * 60_000, available: p.now - 5 * 60_000, u: 1, reset: p.reset / 1000 })) as any;
      if (sql.includes("AS read_at")) return ["a", "b"].map(id => ({ credential: labelHash(id), hour: old, read_at: old, reset: p.reset / 1000, u: 1, fu: 1, requests: 1 })) as any;
      return (sql.includes("AS now") ? [{ now: at }] : []) as any;
    } } });
  const get = async (route: string) => (await handle(new Request("https://dash.test" + route, { headers: { "Tailscale-User-Login": "owner" } }))).json();
  const [overview, accounts, usage, tools] = await Promise.all(["/api/overview", "/api/accounts", "/api/usage", "/api/tools"].map(get));
  const mine = (rows: any[]) => rows.find(r => r.credential === labelHash(p.a.auth_index));
  return { a: mine(overview.accounts), outlook: mine(overview.burn).weekly.outlook, prediction: overview.prediction,
    forecast: mine(overview.forecast.accounts).weekly, routing: accounts.find((c: any) => c.id === "a"),
    usage: usage.claude.find((c: any) => c.account === "a").weekly, tool: tools.rows.find((r: any) => r.name === "Claude · a") };
}

/** The whole writer: its own bundle, its remote program run against a stand-in hub, and the file it leaves. */
async function written(p: Pass) {
  const home = root + "/" + crypto.randomUUID(), dir = home + "/.config/tokenlayer";
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + "/fable-switch.json", JSON.stringify(p.s));
  writeFileSync(home + "/hub.ts", `globalThis.fetch=async url=>Response.json(String(url).includes('/models?')?{models:[{id:'claude-opus-9'}]}:${JSON.stringify({ files: p.obs })});`);
  writeFileSync(home + "/main.ts", `const spawn=Bun.spawn;Bun.spawn=(argv,opts)=>{const cmd=argv.at(-1);
    if(!cmd.includes('TOKENLAYER_USAGE_TRANSFER'))return {exited:Promise.resolve(0),stdout:new Blob(['']).stream()};
    return spawn(['/bin/sh','-c','('+cmd.replace('. ~/.config/tokenlayer/hub.env;','true;').replace('/opt/homebrew/bin/bun -e',${JSON.stringify(`'${process.execPath}' --preload '${home}/hub.ts' -e`)})+') | tee "$HOME/transfer.json"'],opts);};`);
  const proc = Bun.spawn([process.execPath, "--preload", home + "/main.ts", writer], { stdout: "pipe", stderr: "pipe",
    env: { HOME: home, PATH: process.env.PATH, CLIPROXY_MGMT_KEY: "fixture-key" } });
  await proc.exited;
  expect(existsSync(dir + "/usage.json")).toBe(true);
  const file = JSON.parse(readFileSync(dir + "/usage.json", "utf8")), transfer = readFileSync(home + "/transfer.json", "utf8");
  expect(file.stale).toBe(false);
  return { a: file.accounts.find((x: any) => x.label === labelHash(p.a.auth_index)), claude: file.claude, transfer };
}
const idleWeek = (): Limit[] => [{ kind: "weekly_all", percent: 0, resets_at: null }];
const idleBoth = (): Limit[] => [...idleWeek(), { kind: "weekly_scoped", percent: 0, resets_at: null, scope: fableScope }];

test("a cleared account whose week has not begun is free on the page and in the usage file, with no reset time", async () => {
  const p = await pass(idleBoth);
  expect(p).toMatchObject({ posts: 1, result: "cleared" });
  expect(drainRank(p.s, p.a).rank).toBe(0); // Routing was right all along.
  const seen = await page(p);
  for (const window of ["weekly", "fable"]) expect(seen.a[window]).toMatchObject({ state: "fresh", pct: 0, idle: true, reset_at: null, basis: "measured",
    words: "Nothing used yet. The week starts with the next request." });
  expect(seen.a.stale).toBe(false);
  expect(seen.outlook).toMatchObject({ kind: "unknown", words: "Nothing used yet. The week starts with the next request." });
  expect(seen.prediction.pool_empty_at).toBeNull();
  expect(seen.forecast.points).toBeNull();
  expect(seen.routing).toMatchObject({ weekly: { utilization: 0, status: "allowed", reset: null, stale: false, idle: true }, fable: { utilization: 0, idle: true } });
  expect(seen.usage).toMatchObject({ used_pct: 0, left_pct: 100, resets_at: null, stale: false });
  expect(seen.tool.pct).toBeNull();
  const file = await written(p);
  expect(file.a).toMatchObject({ left_pct: 100, fable_left_pct: 100, weekly_pct: 0, next_reset: null, basis: "measured", active: true, stale: false });
  expect(file.a.status).not.toBe("rejected");
  expect(file.claude).toMatchObject({ left_pct_total: 100, pool_empty_at: null });
});

test("a cleared account with a dated reading shows that reading, and can win again", async () => {
  const p = await pass(now => [{ kind: "weekly_all", percent: 5, resets_at: iso(now + 24 * HOUR) }]);
  expect(p.result).toBe("cleared");
  const seen = await page(p);
  expect(seen.a.weekly).toMatchObject({ pct: 5, basis: "measured", state: "fresh" });
  expect(seen.a.weekly.idle).toBeUndefined();
  expect(Date.parse(seen.a.weekly.reset_at)).toBeGreaterThan(p.now);
  expect(seen.routing.weekly).toMatchObject({ utilization: 0.05, stale: false });
  // Nobody read a Fable limit since the reset, so it is unknown: neither used up nor free.
  expect(seen.a.fable).toMatchObject({ state: "none", pct: null, reset_at: null });
  const file = await written(p);
  expect(file.a).toMatchObject({ left_pct: 95, active: true, status: "unknown", weekly_status: "allowed", fable_left_pct: null });
  // The transfer carries the hub's list, fixed reading fields and the routing rank. Nothing else of the controller's file.
  const sent = JSON.parse(file.transfer);
  expect(Object.keys(sent).sort()).toEqual(["files", "recovery_meters", "routing"]);
  for (const m of Object.values(sent.recovery_meters).flatMap((x: any) => Object.values(x)))
    expect(Object.keys(m as object).sort()).toEqual(["observedAt", "reset", "source", "utilization"]);
  expect(file.transfer).not.toMatch(/superseded|checkedAt|unused|directAttempts|baseline/);
});

test("the controller's own copy of the superseded header is not a newer reading", async () => {
  // The old usage answer lists no limits, so the controller keeps the hub's Fable header, a minute old, as its last Fable reading.
  const p = await pass(() => null, { seen: 60_000, before: a => { a.cooldowns![0]!.scope = "credential"; } });
  expect(p.result).toBe("cleared");
  expect(p.s.recovery!.a!.meters!.fable).toMatchObject({ source: "hub", utilization: 1 });
  expect((await page(p)).a.fable).toMatchObject({ state: "none", pct: null });
  expect((await written(p)).a).toMatchObject({ left_pct: 95, fable_left_pct: null, fable_status: null });
});

test("with no reading since the clear the account is unknown, never used up and never free", async () => {
  const p = await pass(idleWeek);
  delete p.s.recovery!.a!.idle; // A state file from before the controller noted which windows had not begun.
  const seen = await page(p);
  expect(seen.a.weekly).toMatchObject({ state: "none", pct: null, reset_at: null, words: "No reading yet" });
  expect(seen.outlook.kind).toBe("unknown");
  // The stored history still ends on the refused header, five minutes old.
  expect(seen.forecast).toMatchObject({ points: null, cause: "no-readings" });
  expect(seen.routing.weekly).toMatchObject({ utilization: null, reset: null });
  const file = await written(p);
  expect(file.a).toMatchObject({ left_pct: null, basis: null, next_reset: null });
  expect(file.claude.pool_empty_at).toBeNull();
});

for (const [name, change, clears] of [
  ["a newer refusal", (p: Pass) => { p.a.quota = header("7d", 1, p.reset, p.now - 1000); }, true],
  ["another account index", (p: Pass) => { p.a.auth_index = "replaced"; }, true],
  ["an unconfirmed clear while the hold goes on", () => {}, false],
] as const) test(`still used up: ${name}`, async () => {
  const p = await pass(idleBoth, { clears });
  expect(p.result).toBe(clears ? "cleared" : "unconfirmed");
  change(p);
  const seen = await page(p);
  expect(seen.a.weekly).toMatchObject({ pct: 100, status: "rejected" });
  expect(seen.outlook.kind).toBe("out");
  expect(seen.routing.weekly).toMatchObject({ utilization: 1, status: "rejected" });
  expect((await written(p)).a).toMatchObject({ left_pct: 0, weekly_status: "rejected", active: false });
});

for (const [name, fault, blocked] of [
  ["disabled", { disabled: true }, "disabled"],
  ["signed out", { status: "error", unavailable: true, status_message: "401 unauthorized" }, "auth"],
] as const) test(`a cleared account that is ${name} still cannot serve`, async () => {
  const p = await pass(idleBoth);
  Object.assign(p.a, fault);
  expect((await page(p)).a.blocked).toBe(blocked);
  const file = await written(p);
  expect(file.a).toMatchObject({ last_status: "rejected", active: false });
  expect(file.claude.pool_empty_at).not.toBeNull();
});

test("the rule leaves an account with nothing superseded untouched", () => {
  const c = observed("a");
  expect(currentQuota(state(), c, Date.now())).toBe(c);
});
