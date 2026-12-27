// The provider resets an account early and the controller clears the hub's hold. The hub keeps its last header, "rejected,
// 100%", until the next request. Neither the page nor the usage file may go on calling that account used up.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHandler } from "../../src/dashboard/server";
import { currentQuota, drainRank, plan, type Observation, type State } from "../../src/fable/core";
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
  const reads = () => reconcile(s, { observations: async () => structuredClone(obs), request: async (_, path, body) => {
    const index = (body as { auth_index: string }).auth_index;
    if (path === "/routing/cooldown/reset") { posts++; if (o.clears !== false) a.cooldowns = []; return {}; }
    const limits = index === "a" ? answer(now) : [{ kind: "weekly_all", percent: 100, resets_at: iso(reset) }];
    return { status_code: 200, body: JSON.stringify(limits ? { five_hour: null, limits }
      : { five_hour: null, seven_day: { utilization: 5, resets_at: iso(reset) } }) };
  } }, () => {});
  await reads();
  /** The controller's next pass, a check interval later. */
  const again = async () => { s.recovery!.a!.checkedAt -= HOUR; await reads(); return s.recovery!.a!.result; };
  return { s, obs, a, b, now, reset, posts, again, result: s.recovery!.a!.result };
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
  const [overview, accounts, usage, tools, limits] = await Promise.all(["/api/overview", "/api/accounts", "/api/usage", "/api/tools", "/api/limits"].map(get));
  const mine = (rows: any[]) => rows.find(r => r.credential === labelHash(p.a.auth_index));
  return { limits: limits.cards[0].limits, a: mine(overview.accounts), outlook: mine(overview.burn).weekly.outlook, prediction: overview.prediction,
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
  for (const window of ["weekly", "fable"]) expect(seen.a[window]).toMatchObject({ state: "fresh", pct: 0, reset_at: null, basis: "measured" });
  expect(seen.a.stale).toBe(false);
  expect(seen.prediction.pool_empty_at).toBeNull();
  expect(seen.forecast.points).toBeNull();
  expect(seen.routing).toMatchObject({ weekly: { utilization: 0, status: "allowed", reset: null, stale: false, idle: true }, fable: { utilization: 0, idle: true } });
  expect(seen.usage).toMatchObject({ used_pct: 0, left_pct: 100, resets_at: null, stale: false });
  expect(seen.tool.pct).toBeNull();
  const file = await written(p);
  expect(file.a).toMatchObject({ left_pct: 100, fable_left_pct: 100, weekly_pct: 0, next_reset: null, basis: "measured", active: true, stale: false });
  for (const [i, window] of ["weekly", "fable"].entries()) {
    const account = seen.limits[i].each.find((a: any) => a.account === labelHash(p.a.auth_index));
    expect(account.left).toBe(100 - seen.routing[window!].utilization * 100);
    expect(account.left).toBe(i ? file.a.fable_left_pct : file.a.left_pct);
    expect(account.reset).toBeNull();
  }
  expect(file.a.status).not.toBe("rejected");
  expect(file.claude).toMatchObject({ left_pct_total: 100, pool_empty_at: null });
});

test("a cleared account with a dated reading shows that reading, and can win again", async () => {
  const p = await pass(now => [{ kind: "weekly_all", percent: 5, resets_at: iso(now + 24 * HOUR) }]);
  expect(p.result).toBe("cleared");
  const seen = await page(p);
  expect(seen.a.weekly).toMatchObject({ pct: 5, basis: "measured", state: "fresh" });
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
  const file = await written(p);
  expect(file.a).toMatchObject({ left_pct: 0, weekly_status: "rejected", active: false });
  // Fable runs on the same week, so its own unused window is not free either.
  expect([null, 0]).toContain(file.a.fable_left_pct);
});

for (const [minutes, rank, used, hours] of [[1, 2, 100, 24], [6, 0, 5, 36]] as const)
test(`a usage read with room and a refusal ${minutes} min old: the outputs side with the planner`, async () => {
  const p = await pass(poll, { before: (a, now) => { a.cooldowns = [];
    a.quota = header("7d", 1, now + 24 * HOUR, now - minutes * 60_000);
    a.model_quotas = { [FABLE]: header("7d_oi", 1, now + 24 * HOUR, now - minutes * 60_000) }; } });
  expect(drainRank(p.s, p.a).rank).toBe(rank);
  for (const window of ["weekly", "fable"] as const)
    expect(await outputs(p, window)).toEqual(all(used, Math.floor((p.now + hours * HOUR) / 1000)));
});

const dated = (now: number): Limit[] => [{ kind: "weekly_all", percent: 5, resets_at: iso(now + 24 * HOUR) }];
test("the writer reports no room for a measured week under representative refusal", async () => {
  const p = await pass(dated);
  expect(p.s.recovery!.a!.meters!.weekly!.utilization).toBe(.05);
  p.a.quota = { observed_at: iso(p.now - 60_000), signals: {
    [PREFIX + "Representative-Claim"]: "seven_day", [PREFIX + "Status"]: "rejected",
    [PREFIX + "Reset"]: String(Math.floor(p.reset / 1000)) } };
  expect(drainRank(p.s, p.a).rank).toBe(2);
  expect((await written(p)).a.left_pct).toBe(0);
});
test("bundled writer counts a Fable refusal at 20% used as zero left", async () => {
  const p = await pass(idleBoth);
  ordinary(p, header("7d_oi", .2, p.reset, 0, "rejected").signals);
  expect((await written(p)).a).toMatchObject({ left_pct: 97, fable_left_pct: 0, fable_status: "rejected" });
});
for (const [name, answer] of [["an unused week", idleBoth], ["a dated reading", dated]] as const)
test(`a renewed quota block with the old header is used up again, after ${name}`, async () => {
  const p = await pass(answer);
  p.a.quota_blocked = true; // No dated cooldown, and the hub still lists the header the clear superseded.
  expect(drainRank(p.s, p.a).rank).toBe(2);
  const seen = await page(p);
  for (const window of ["weekly", "fable"]) expect(seen.a[window]).toMatchObject({ pct: 100, status: "rejected" });
  expect(seen.routing).toMatchObject({ weekly: { utilization: 1, status: "rejected" }, fable: { utilization: 1 } });
  const file = await written(p);
  expect(file.a).toMatchObject({ left_pct: 0, fable_left_pct: 0, weekly_status: "rejected", active: false });
  // The same block after the hub has let the header go: nothing says free, and nothing is made up.
  p.a.quota = undefined; p.a.model_quotas = {};
  expect((await page(p)).a).toMatchObject({ weekly: { pct: null }, fable: { pct: null } });
  expect((await written(p)).a).toMatchObject({ left_pct: null, fable_left_pct: null, active: false });
  // Nor is a blocked account the active one because a newer header allows the week.
  p.a.quota = header("7d", 0.03, p.reset, p.now - 1000);
  expect(drainRank(p.s, p.a).rank).toBe(2);
  expect((await written(p)).a).toMatchObject({ status: "rejected", active: false });
});

for (const [name, hold] of [
  ["a retry time", (p: Pass) => ({ next_retry_after: iso(p.now + HOUR) })],
  ["a provider error", () => ({ status: "error", status_message: "quota exhausted" })],
  ["a short cooldown", (p: Pass) => ({ cooldowns: [{ scope: "credential", reason: "transient_rate_limit", retry_at: iso(p.now + HOUR) }] })],
] as const) test(`an unused week is not called free while the planner holds the account: ${name}`, async () => {
  const p = await pass(idleBoth);
  Object.assign(p.a, hold(p));
  expect(drainRank(p.s, p.a).rank).toBe(2);
  expect((await page(p)).a).toMatchObject({ weekly: { pct: null }, fable: { pct: null } });
  expect((await written(p)).a).toMatchObject({ left_pct: null, fable_left_pct: null, active: false });
});

const PREFIX = "Anthropic-Ratelimit-Unified-";
/** The hub's next account header: an ordinary week with room, and whatever it says of Fable. */
const ordinary = (p: Pass, fable: Record<string, string> = {}) => { p.a.quota = { ...header("7d", 0.03, p.reset, p.now - 1000) };
  Object.assign(p.a.quota.signals!, fable); };
const refusals = (p: Pass) => ({
  "with its level": { ...header("7d_oi", 1, p.reset, 0).signals },
  "without a level": { [PREFIX + "7d_oi-Status"]: "rejected", [PREFIX + "7d_oi-Reset"]: String(Math.floor(p.reset / 1000)) },
  "as the header's main claim": { [PREFIX + "Representative-Claim"]: "seven_day_oi", [PREFIX + "Status"]: "rejected", [PREFIX + "Reset"]: String(Math.floor(p.reset / 1000)) },
});
for (const kind of ["with its level", "without a level", "as the header's main claim"] as const)
test(`a newer Fable refusal in the account's header is not hidden, ${kind}`, async () => {
  const p = await pass(idleBoth);
  ordinary(p, refusals(p)[kind]);
  // The planner sees it: Fable goes to the other account, which has room.
  p.s.recovery!.b!.meters = {}; // Its own last read said full. Here only its header speaks.
  const other = { ...p.b, quota: header("7d", 0.1, p.reset + 48 * HOUR, p.now), model_quotas: {} };
  expect(plan({ ...p.s, mode: "partition" }, [p.a, other], Date.now()).desired.a).toEqual({ priority: 100, excluded_models: [FABLE] });
  const seen = await page(p), file = await written(p), level = kind === "with its level" ? 100 : null;
  expect(seen.a.fable.pct).toBe(level);
  expect(seen.routing.fable.utilization).toBe(level && 1);
  expect(file.a.fable_left_pct).toBe(level && 0);
  if (kind !== "as the header's main claim") {
    expect(seen.a.fable.status).toBe("rejected");
    expect(file.a.fable_status).toBe("rejected");
  }
  // Ordinary traffic keeps its room.
  expect(seen.a.weekly).toMatchObject({ pct: 3, status: "allowed" });
  expect(file.a).toMatchObject({ left_pct: 97, active: true });
});

test("the newest word on Fable is shown: allowance in the account's header after a clear, or a later Fable answer", async () => {
  const p = await pass(idleBoth);
  ordinary(p, header("7d_oi", 0.2, p.reset, 0).signals);
  expect((await page(p)).a.fable).toMatchObject({ pct: 20, status: "allowed" });
  expect((await written(p)).a.fable_left_pct).toBe(80);
  ordinary(p, refusals(p)["with its level"]);
  p.a.model_quotas = { [FABLE]: header("7d_oi", 0.1, p.reset, p.now - 10) };
  expect((await page(p)).a.fable).toMatchObject({ pct: 10, status: "allowed" });
  expect((await written(p)).a.fable_left_pct).toBe(90);
  // A header that only allows Fable, with no level, does not hide the level the hub does list.
  p.a.model_quotas = { [FABLE]: header("7d_oi", 0.4, p.reset, p.now - 5000) };
  ordinary(p, { [PREFIX + "7d_oi-Status"]: "allowed" });
  expect((await page(p)).a.fable).toMatchObject({ pct: 40 });
  expect((await written(p)).a.fable_left_pct).toBe(60);
});

test("a superseded copy stays gone after the hub has replaced the header it came from", async () => {
  // One header refuses both windows and no Fable answer is listed. The old usage answer says nothing of Fable.
  const p = await pass(() => null, { seen: 60_000, before: a => {
    Object.assign(a.quota!.signals!, a.model_quotas![FABLE]!.signals); a.model_quotas = {}; } });
  expect(p.result).toBe("cleared");
  expect(p.s.recovery!.a!.meters!.fable).toMatchObject({ source: "hub", utilization: 1 });
  ordinary(p);
  expect((await page(p)).a).toMatchObject({ weekly: { pct: 5 }, fable: { state: "none", pct: null } });
  const file = await written(p);
  expect(file.a).toMatchObject({ fable_left_pct: null, active: true });
  expect(file.transfer).not.toMatch(/superseded|"from"/);
  // While the hub holds the account again, that refusal counts again.
  p.a.cooldowns = [{ scope: "credential", reason: "quota", retry_at: iso(p.reset) }] as Observation["cooldowns"];
  expect((await page(p)).a.fable).toMatchObject({ pct: 100 });
  p.a.cooldowns = [];
  // State from before the mark: as it was, the copy shows once its header is gone.
  for (const key of ["from", "supersededAt"]) delete (p.s.recovery!.a!.meters!.fable as any)[key];
  expect((await page(p)).a.fable).toMatchObject({ pct: 100 });
});

/** What each output says of a window: percent used, and when it resets. */
async function outputs(p: Pass, window: "weekly" | "fable") {
  const seen = await page(p), file = (await written(p)).a, seconds = (v: string | null) => v === null ? null : Date.parse(v) / 1000;
  const own = seen.routing[window];
  return { accounts: [own.utilization === null ? null : own.utilization * 100, own.reset === null ? null : Number(own.reset)],
    overview: [seen.a[window].pct, seconds(seen.a[window].reset_at)], file: [file[window + "_pct"], seconds(file[window + "_resets_at"])] };
}
const all = (used: number | null, at: number | null) => ({ accounts: [used, at], overview: [used, at], file: [used, at] });
const poll = (now: number): Limit[] => [{ kind: "weekly_all", percent: 5, resets_at: iso(now + 36 * HOUR) },
  { kind: "weekly_scoped", percent: 5, resets_at: iso(now + 36 * HOUR), scope: fableScope }];
for (const [name, seen, used, hours] of [["an ordinary poll after an allowed header", 30_000, 5, 36], ["an allowed header after the poll", -5, 60, 24]] as const)
test(`every output shows the same, newest reading: ${name}`, async () => {
  const before = (a: Observation, now: number) => { a.cooldowns = [];
    a.quota = header("7d", 0.6, now + 24 * HOUR, now - 30_000); a.model_quotas = { [FABLE]: header("7d_oi", 0.6, now + 24 * HOUR, now - 30_000) }; };
  const p = await pass(poll, { before });
  expect(p.posts).toBe(0);
  if (seen < 0) { await Bun.sleep(5); for (const q of [p.a.quota!, p.a.model_quotas![FABLE]!]) q.observed_at = iso(Date.now()); }
  for (const window of ["weekly", "fable"] as const) expect(await outputs(p, window)).toEqual(all(used, Math.floor((p.now + hours * HOUR) / 1000)));
  const { weekly, order } = (await page(p)).routing;
  expect(order.week).toBe(Number(weekly.reset) * 1000);
  expect(order.out).toBe(false);
  // Use outside the hub is still measured between the hub's own readings.
  expect(p.a.quota!.signals![PREFIX + "7d-Utilization"]).toBe("0.6");
});

for (const clears of [true, false])
test(`a dated reading ${clears ? "counts after a confirmed clear" : "alone never ends a hold: the account stays used up everywhere"}`, async () => {
  const p = await pass(poll, { clears });
  expect(p.result).toBe(clears ? "cleared" : "unconfirmed");
  expect(drainRank(p.s, p.a).rank).toBe(clears ? 0 : 2);
  for (const window of ["weekly", "fable"] as const)
    expect(await outputs(p, window)).toEqual(all(clears ? 5 : 100, Math.floor((clears ? p.now + 36 * HOUR : p.reset) / 1000)));
  const { weekly, order } = (await page(p)).routing;
  expect(order.out).toBe(!clears);
  if (clears) expect(order.week).toBe(Number(weekly.reset) * 1000);
  expect((await written(p)).a.active).toBe(clears);
});

test("of two headers from the same moment the planner's one counts: the account's own", async () => {
  const p = await pass(idleBoth);
  p.s.recovery!.b!.meters = {};
  const other = { ...p.b, quota: header("7d", 0.1, p.reset + 48 * HOUR, p.now), model_quotas: {} };
  ordinary(p, refusals(p)["with its level"]);
  p.a.model_quotas = { [FABLE]: { ...header("7d_oi", 0.1, p.reset, 0), observed_at: p.a.quota!.observed_at! } };
  expect(plan({ ...p.s, mode: "partition" }, [p.a, other], Date.now()).desired.a).toEqual({ priority: 100, excluded_models: [FABLE] });
  expect(await outputs(p, "fable")).toEqual(all(100, Math.floor(p.reset / 1000)));
});

test("the controller's reading past its reset: every output says the new week is full, and when it ends", async () => {
  const p = await pass(poll, { before: a => { a.cooldowns = []; } });
  const passed = Math.floor((p.now - HOUR) / 1000), read = { utilization: 0.6, reset: passed * 1000, observedAt: p.now - 2 * HOUR, source: "usage" as const };
  p.a.quota = undefined; p.a.model_quotas = {};
  p.s.recovery!.a!.meters = { weekly: read, fable: read };
  for (const window of ["weekly", "fable"] as const) expect(await outputs(p, window)).toEqual(all(0, passed + 7 * 24 * 3600));
});

// The hub has met no refusal yet: its header, if it lists one, still allows the week.
const nearly = { before: (a: Observation, now: number) => { a.cooldowns = []; a.model_quotas = {};
  a.quota = header("7d", 0.97, now + 24 * HOUR, now - 10 * 60_000); } };
const unusedFable = { kind: "weekly_scoped", percent: 0, resets_at: null, scope: fableScope };
for (const listed of [true, false])
test(`an unused Fable window is not free when the same read says the week is used up, ${listed ? "beside an allowed header" : "with no header"}`, async () => {
  const p = await pass(now => [{ kind: "weekly_all", percent: 100, resets_at: iso(now + 24 * HOUR) }, unusedFable], nearly);
  if (!listed) p.a.quota = undefined;
  expect(drainRank(p.s, p.a).rank).toBe(2);
  expect(await outputs(p, "weekly")).toEqual(all(100, Math.floor(p.reset / 1000)));
  expect(await outputs(p, "fable")).toEqual(all(null, null));
});

test("an unused Fable window is not free while the same read says the five-hour limit is full; the week keeps its number", async () => {
  const p = await pass(now => [{ kind: "session", percent: 100, resets_at: iso(now + 2 * HOUR) },
    { kind: "weekly_all", percent: 40, resets_at: iso(now + 24 * HOUR) }, unusedFable], nearly);
  expect(await outputs(p, "weekly")).toEqual(all(40, Math.floor(p.reset / 1000)));
  expect(await outputs(p, "fable")).toEqual(all(null, null));
});

test("an unused Fable window in a week that runs: nothing used yet, and no word of the week starting", async () => {
  const p = await pass(now => [{ kind: "weekly_all", percent: 40, resets_at: iso(now + 24 * HOUR) }, unusedFable], nearly);
  const seen = await page(p);
  expect(seen.a.weekly.pct).toBe(40);
  expect(seen.routing.fable).toMatchObject({ utilization: 0, idle: true, reset: null });
  expect(seen.routing.weekly.idle).toBeUndefined();
  expect((await written(p)).a).toMatchObject({ left_pct: 60, fable_left_pct: 100 });
  p.s.recovery!.a!.idle!.at -= HOUR; // An old reading of it says that it is old.
  expect((await page(p)).a.fable).toMatchObject({ state: "stale", words: "Last read 1 h ago. It may be out of date" });
});

for (const [name, week, used] of [["dated", { percent: 60, resets_at: "" }, 60], ["not begun", { percent: 0, resets_at: null }, 0]] as const)
test(`a hold on Fable alone leaves the account's week as read: ${name}`, async () => {
  const p = await pass(now => [{ kind: "weekly_all", ...week, resets_at: week.resets_at === null ? null : iso(now + 24 * HOUR) },
    { kind: "weekly_scoped", percent: 5, resets_at: iso(now + 24 * HOUR), scope: fableScope }], { before: (a, now) => {
    a.quota = undefined; a.model_quotas = {};
    a.cooldowns = [{ scope: "model", model_key: FABLE, reason: "quota", retry_at: iso(now + 24 * HOUR) }] as Observation["cooldowns"]; } });
  expect(p.posts).toBe(0);
  expect(drainRank(p.s, p.a).rank).toBe(0);
  expect(await outputs(p, "weekly")).toEqual(all(used, used ? Math.floor(p.reset / 1000) : null));
  expect(await outputs(p, "fable")).toEqual(all(null, null));
});

test("while a five-hour limit holds the account, its week is still the newest reading", async () => {
  const p = await pass(poll, { before: (a, now) => {
    a.quota = header("7d", 0.03, now + 24 * HOUR, now - HOUR); a.quota.signals![PREFIX + "5h-Status"] = "rejected"; a.model_quotas = {}; } });
  expect(p.posts).toBe(0);
  expect((await outputs(p, "weekly"))).toEqual(all(5, Math.floor((p.now + 36 * HOUR) / 1000)));
});

test("clear, block again, clear again: free, used up, free", async () => {
  const p = await pass(idleBoth), look = async () => {
    const seen = await page(p), file = await written(p);
    return [seen.a.weekly.pct, seen.a.fable.pct, file.a.left_pct, file.a.fable_left_pct, file.a.active];
  };
  expect(await look()).toEqual([0, 0, 100, 100, true]);
  p.a.quota = header("7d", 1, p.reset, Date.now()); p.a.model_quotas = { [FABLE]: header("7d_oi", 1, p.reset, Date.now()) };
  p.a.cooldowns = [{ scope: "credential", reason: "quota", retry_at: iso(p.reset) }] as Observation["cooldowns"];
  p.a.quota_blocked = true;
  expect(await look()).toEqual([100, 100, 0, 0, false]);
  p.a.quota_blocked = false; // The hub drops the flag with its hold.
  await Bun.sleep(5);
  expect(await p.again()).toBe("cleared");
  expect(p.a.cooldowns).toEqual([]);
  expect(await look()).toEqual([0, 0, 100, 100, true]);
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
