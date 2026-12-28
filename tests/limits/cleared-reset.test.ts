import { expect, test, setSystemTime } from "bun:test";
import { unlinkSync } from "node:fs";
import { createHandler, fableLimited, quota, selectorRanks } from "../../src/dashboard/server";
import { currentReadings } from "../../src/fable/current-readings";
import { recoveryEnvelope } from "../../src/usage/recovery-transfer";
import { enrich } from "../../src/usage/projection";
import { drainRank, quotaKey, type Observation, type RecoveryCheck } from "../../src/fable/core";
import { labelHash } from "../../src/lib/hash";
import { limitsAnswer } from "../../src/limits/answer";
import { H } from "../../src/limits/project";
import { models, observed, state } from "../fable/fixtures";

async function answer(kind: "dated" | "unused" | "unknown" | "refused" | "held", pair = false) {
  const now = Date.now(), at = now - H, reset = now + 36 * H;
  const a = observed("a", 1, 1), old = a.quota!;
  old.observed_at = new Date(now - 3 * H).toISOString();
  for (const w of ["7d", "7d_oi"]) {
    old.signals![`Anthropic-Ratelimit-Unified-${w}-Status`] = "rejected";
    old.signals![`Anthropic-Ratelimit-Unified-${w}-Reset`] = String(Math.floor((now + H) / 1000));
  }
  const check: RecoveryCheck = { index: "a", checkedAt: at, result: "cleared", superseded: [quotaKey(old)] };
  const meter = { source: "usage" as const, observedAt: at, utilization: .05, reset };
  if (kind === "dated") check.meters = { weekly: meter, fable: meter };
  else if (kind !== "unknown") check.idle = { at, weekly: 0, five: 0, fable: 0, unused: ["weekly", "fable"] };
  if (kind === "held") a.quota_blocked = true;
  if (kind === "refused") old.observed_at = new Date(now - 1000).toISOString();
  const obs = pair ? [a, observed("b", .2, .2)] : [a];
  const read = limitsAnswer({ queryJSON: async <T>(sql: string) => (sql.includes("proxy_usage")
    ? ["weekly", "fable"].flatMap(meter => [
      { credential: labelHash("a"), at: now - 3 * H, meter, u: 1, reset: now + H },
      { credential: labelHash("b"), at: now - 4 * H, meter, u: .3, reset: now + H }])
    : []) as T[] }, { observations: async () => obs, quota, ranks: selectorRanks, model: models[0]!,
      state: () => ({ ...state(), recovery: { a: check } }) });
  return { limits: (await read()).cards[0]!.limits, at, reset };
}

for (const kind of ["dated", "unused"] as const) test("cleared week and Fable keep the reset step with " + kind, async () => {
  const { limits, at, reset } = await answer(kind);
  for (const l of limits) {
    expect(l.left).toBe(kind === "unused" ? 100 : 95);
    expect(l.each[0]!.reset).toBe(kind === "unused" ? null : reset);
    expect(l.past_resets).toMatchObject([{ t: at, gain: 100 }]);
  }
});

for (const pair of [false, true]) test("a cleared header cannot supply the missing reading, pair=" + pair, async () => {
  const { limits, at } = await answer("unknown", pair);
  for (const l of limits) {
    expect(l.left).toBeNull();
    expect(l.burn).toBeNull();
    expect(l.past.flatMap(s => s.pts).at(-1)).toEqual([at - 2 * H, pair ? 70 : 0]);
  }
});

for (const kind of ["refused", "held"] as const) test("a new refusal or renewed hold wins: " + kind, async () => {
  for (const l of (await answer(kind)).limits) expect(l.left).toBe(0);
});

test("a past retry date beats a stale countdown after a confirmed clear", () => {
  const now = Date.now(), a = observed("a", 1, 1);
  Object.assign(a, { provider: "claude", account_type: "oauth" });
  a.quota!.observed_at = new Date(now - H).toISOString();
  a.quota!.signals!["Anthropic-Ratelimit-Unified-7d-Status"] = "rejected";
  a.quota_blocked = false;
  a.cooldowns = [{ scope: "credential", reason: "quota", retry_at: new Date(now - 1000).toISOString(), remaining_seconds: 120 }];
  const check: RecoveryCheck = { index: "a", checkedAt: now - 10 * 60_000, result: "cleared", superseded: [quotaKey(a.quota)] };
  expect(currentReadings(check, a, now).shown.quota).toBeUndefined();
});

test("a clear changes only its own share of both pools", async () => {
  for (const l of (await answer("unused", true)).limits) expect(l.left).toBe(180);
});

for (const kind of ["flag", "credential", "representative", "model", "cooling", "rejected", "missing"] as const)
test("stored history and current readings without a clear: " + kind, async () => {
  const now = Date.now(), model = models[0]!, at = now - 1000;
  const scoped = ["representative", "model"].includes(kind);
  const window = scoped ? "fable" : "weekly";
  const a = observed("a");
  Object.assign(a, { provider: "claude", account_type: "oauth" });
  delete a.quota;
  delete a.model_quotas;
  const check: RecoveryCheck = { index: "a", checkedAt: at, result: "checked" };
  if (kind === "cooling") check.idle = { at, five: 0, weekly: 0, fable: 0, unused: ["weekly"] };
  else if (kind !== "missing" && kind !== "rejected")
    check.meters = { [window]: { source: "usage", observedAt: at, utilization: .05, reset: now + H } };
  if (kind === "flag") a.quota_blocked = true;
  if (kind === "model" || kind === "credential" || kind === "cooling")
    a.cooldowns = [{ scope: kind === "model" ? "model" : "credential", model_key: model,
      reason: kind === "cooling" ? "retry" : "quota", retry_at: new Date(now + H).toISOString() }];
  const prefix = "anthropic-ratelimit-unified-";
  if (kind === "representative") a.quota = { observed_at: new Date(at).toISOString(),
    signals: { [prefix + "representative-claim"]: "7d_oi", [prefix + "status"]: "rejected" } };
  if (kind === "rejected") a.quota = { observed_at: new Date(at).toISOString(),
    signals: { [prefix + "7d-status"]: "rejected" } };
  const result = await readings(a, check, now, [{ meter: window, u: scoped ? .2 : .4 }]);
  const left = kind === "representative" ? 0 : null;
  expect(result.file[scoped ? 1 : 0]).toBe(left);
  expect(result.routing[scoped ? 1 : 0]).toBe(left === 0 ? 1 : null);
  expect(result.page[scoped ? 1 : 0]).toBe(kind === "missing" ? 60 : left);
});

async function readings(a: Observation, check: RecoveryCheck, now: number, rows: { meter: string; u: number }[], detail = false) {
  const s = { ...state(), recovery: { a: check } };
  const path = ".local/limits-" + crypto.randomUUID();
  await Bun.write(path, JSON.stringify(s));
  try {
    const handler = createHandler({ logins: ["viewer"], origin: "https://example.test", secret: "fixture", path,
      hub: { observations: async () => [a], catalog: async () => models } as any,
      vendorSnapshot: async () => ({ error: "none" }) as any,
      ch: { queryJSON: async <T>(sql: string) => (sql.includes("proxy_usage") ? rows.map(row =>
        ({ ...row, credential: labelHash("a"), at: now - H, reset: now + H })) : []) as T[] } });
    const get = async (route: string): Promise<any> => (await handler(new Request("https://example.test/api/" + route,
      { headers: { "Tailscale-User-Login": "viewer" } }))).json();
    const transfer = { files: [currentReadings(check, a, now).shown], recovery_meters: recoveryEnvelope(s, now, [a]) };
    const file = enrich(JSON.parse(JSON.stringify(transfer)), [], now);
    const account = (await get("accounts"))[0];
    const limits = (await get("limits")).cards[0].limits;
    return { rank: drainRank(s, a, now).rank, routing: [account.weekly.utilization, account.fable.utilization],
      ...(detail ? { limited: fableLimited({ ...s, mode: "partition", fableSplit: "reset-first" }, a, true, now),
        history: file.history, limits, reset: account.fable.reset } : {}),
      file: [file.accounts[0]!.left_pct, file.accounts[0]!.fable_left_pct],
      page: limits.map((l: { left: number | null }) => l.left) };
  } finally { unlinkSync(path); }
}

for (const [kind, rank, week, page] of [
  ["hold", 2, null, [null, null]], ["direct", 2, null, [null, null]],
  ["seven_day", 2, null, [null, null]], ["7d", 2, 1, [0, 0]],
  ["five_hour", 2, .05, [95, 80]], ["clear", 0, null, [null, 80]], ["ordinary", 0, .4, [60, 80]],
] as const) test("week and Fable beside the planner, Routing and writer: " + kind, async () => {
  const now = Date.now(), at = now - 1000, p = "anthropic-ratelimit-unified-";
  const a = observed("a", .4, .2);
  Object.assign(a, { provider: "claude", account_type: "oauth" });
  a.model_quotas = { [models[0]!]: { observed_at: new Date(now - 600_000).toISOString(),
    signals: { [p + "7d_oi-utilization"]: "0.2", [p + "7d_oi-status"]: "allowed" } } };
  const check: RecoveryCheck = { index: "a", checkedAt: at, result: "checked" };
  if (kind === "clear" || kind === "hold") {
    delete a.quota;
    if (kind === "hold") a.quota_blocked = true;
    else Object.assign(check, { result: "cleared", superseded: ["old"] });
  } else if (kind !== "ordinary") {
    const key = kind === "direct" ? p + "7d-" : p;
    a.quota = { observed_at: new Date(now - 60_000).toISOString(), signals: {
      [key + "status"]: "rejected", [key + "reset"]: String(Math.floor((now + H) / 1000)),
      ...(kind === "direct" ? {} : { [p + "representative-claim"]: kind }) } };
    if (kind === "7d" || kind === "five_hour")
      check.meters = { weekly: { source: "usage", observedAt: at, utilization: .05, reset: now + H } };
  }
  expect(await readings(a, check, now, [{ meter: "weekly", u: kind === "hold" || kind === "direct" ? 1 : .4 }]))
    .toEqual({ rank, routing: [week, .2], file: [week === null ? null : 100 - week * 100, 80], page });
});

const prefix = "anthropic-ratelimit-unified-";
for (const used of [.99, .2]) for (const kind of ["account", "model", "both", "silent", "older", "allowed", "expired"])
test(`Fable status beside the planner, Routing, writer and Limits: ${kind} ${used}`, async () => {
  const now = Date.now(), at = now - 1000, reset = String(Math.floor((now + H) / 1000));
  const a = observed("a"), p = prefix + "7d_oi-";
  Object.assign(a, { provider: "claude", account_type: "oauth" });
  const amount = { [p + "utilization"]: String(used), [p + "reset"]: String(+reset + 60) };
  const refusal = { [p + "status"]: "rejected", [p + "reset"]: kind === "expired" ? "1" : reset };
  a.quota = { observed_at: new Date(kind === "older" ? at - 90000 : at).toISOString(), signals: {
    [prefix + "7d-utilization"]: ".4", [prefix + "7d-status"]: "allowed", [prefix + "7d-reset"]: reset,
    ...kind === "model" ? {} : amount, ...["account", "both"].includes(kind) ? refusal : {},
    ...kind === "allowed" ? { [p + "status"]: "allowed" } : {} } };
  a.model_quotas = kind === "account" ? {} : { [models[0]!]: {
    observed_at: new Date(at - 60000).toISOString(), signals: {
      ...["model", "both"].includes(kind) ? amount : {}, ...refusal } } };
  const result = await readings(a, { index: "a", checkedAt: at, result: "checked" }, now, [], true);
  const limited = !["allowed", "expired"].includes(kind), left = limited ? 0 : 100 - used * 100;
  expect(result).toMatchObject({ rank: 0, limited, routing: [.4, limited ? 1 : used], file: [60, left], page: [60, left],
    reset: limited ? reset : amount[p + "reset"] });
  const when = kind === "model" ? at - 60000 : Date.parse(a.quota.observed_at!);
  expect(result.history!.filter(r => r.window === "fable")).toMatchObject([{ observed_at: new Date(when).toISOString(), pct: used * 100 }]);
  expect(result.limits[1].past.flatMap((s: any) => s.pts).filter(([t]: number[]) => t === when)).toEqual([[when, 100 - used * 100]]);
});

for (const fable of [false, true]) test("refused week at 99% with Fable header=" + fable, async () => {
  const now = Date.now(), a = observed("a", .99);
  Object.assign(a, { provider: "claude", account_type: "oauth" });
  a.quota = { observed_at: new Date(now - 1000).toISOString(), signals: {
    [prefix + "7d-status"]: "rejected", [prefix + "7d-utilization"]: ".99" } };
  if (!fable) delete a.model_quotas;
  else a.model_quotas![models[0]!]!.observed_at = new Date(now - 1000).toISOString();
  const result = await readings(a, { index: "a", checkedAt: now, result: "checked" }, now, [{ meter: "fable", u: .4 }], true);
  expect(result).toMatchObject({ rank: 2, routing: [1, fable ? .2 : null], file: [0, fable ? 80 : null], page: [0, 0] });
  expect(result.history!.find(r => r.window === "weekly")?.pct).toBe(99);
});

test("a five-hour header cannot hide a full usage week behind stored room", async () => {
  const now = Date.now(), at = now - 60000, a = observed("a");
  Object.assign(a, { provider: "claude", account_type: "oauth" });
  a.quota = { observed_at: new Date(now - 1000).toISOString(), signals: { [prefix + "5h-status"]: "allowed" } };
  a.model_quotas![models[0]!]!.observed_at = new Date(now - 1000).toISOString();
  const check: RecoveryCheck = { index: "a", checkedAt: at, result: "checked",
    meters: { weekly: { source: "usage", observedAt: at, utilization: 1, reset: now + H } } };
  expect(await readings(a, check, now, [{ meter: "weekly", u: .4 }]))
    .toEqual({ rank: 2, routing: [1, .2], file: [0, 80], page: [0, 0] });
});

for (const kind of ["account", "model", "stored", "idle", "newer", "full", "expired", "week", "week-stored"] as const)
test("room before an older refusal cannot return: " + kind, async () => {
  const now = Date.now(), a = observed("a"), week = kind.startsWith("week");
  const window = week ? "weekly" : "fable", i = week ? 0 : 1;
  const age = kind === "model" ? 7200 : kind === "stored" ? 301 : 600;
  const reset = String(Math.floor((now + (kind === "expired" ? -1000 : H)) / 1000));
  Object.assign(a, { provider: "claude", account_type: "oauth" });
  const q = { observed_at: new Date(now - age * 1000).toISOString(), signals: {
    [prefix + "representative-claim"]: week ? "seven_day" : "7d_oi", [prefix + "status"]: "rejected",
    ...kind === "stored" ? { [prefix + "7d-status"]: "allowed" } : { [prefix + "reset"]: reset },
    ...kind === "account" ? { [prefix + "utilization"]: ".99" } : {} } };
  a.quota = kind === "model" ? undefined : q;
  a.model_quotas = kind === "model" ? { [models[0]!]: { observed_at: q.observed_at, signals: {
    [prefix + "7d_oi-status"]: "rejected", [prefix + "7d_oi-reset"]: reset } } } : {};
  const at = now - (kind === "newer" ? 1000 : 3 * H);
  const check: RecoveryCheck = { index: "a", checkedAt: at, result: "checked" };
  if (kind === "idle") check.idle = { at, five: 0, weekly: .05, fable: 0, unused: ["fable"] };
  else if (!kind.endsWith("stored")) check.meters = { [window]: {
    source: "usage", observedAt: at, utilization: kind === "full" ? 1 : .05, reset: now + H } };
  const result = await readings(a, check, now, [{ meter: window, u: .4 }]);
  const left = kind === "newer" || kind === "expired" ? 95 : kind === "full" || kind === "week" ? 0 : null;
  expect([result.file[i], result.page[i], result.routing[i]]).toEqual([left, left, left === null ? null : (100 - left) / 100]);
});

test("a prior Fable window cannot supply a percentage for a fresh refusal", async () => {
  const now = Date.now(), a = observed("a");
  Object.assign(a, { provider: "claude", account_type: "oauth" });
  a.quota = { observed_at: new Date(now - 1000).toISOString(), signals: {
    [prefix + "7d-utilization"]: ".4", [prefix + "7d_oi-status"]: "rejected" } };
  a.model_quotas = { [models[0]!]: { observed_at: new Date(now - H).toISOString(), signals: {
    [prefix + "7d_oi-utilization"]: ".2", [prefix + "7d_oi-reset"]: String(Math.floor((now - 30000) / 1000)) } } };
  expect(await readings(a, { index: "a", checkedAt: now, result: "checked" }, now, [{ meter: "fable", u: .4 }]))
    .toEqual({ rank: 0, routing: [.4, null], file: [60, null], page: [60, null] });
});

test("a header received 50 ms into a build is current even after a clear", async () => {
  const start = Date.now();
  setSystemTime(start);
  try {
    const read = limitsAnswer({ queryJSON: async () => [] }, { observations: async () => {
      setSystemTime(start + 50);
      return [observed("a", .4, .2)];
    }, quota, ranks: selectorRanks, model: models[0]!, state: () => ({ ...state(),
      recovery: { a: { index: "a", result: "cleared", checkedAt: start, superseded: ["old"] } } }) });
    const result = await read();
    expect(result.at).toBe(start);
    expect(result.cards[0]!.limits.map(l => l.left)).toEqual([60, 80]);
  } finally { setSystemTime(); }
});
