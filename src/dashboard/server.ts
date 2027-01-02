import { authBlocked } from "../lib/credential-serving";
import { fiveHourUntil, limitsAnswer, type Who } from "../limits/answer";
import { isBefore } from "../limits/earlier";
import { agentsAnswer } from "../agents/answer";
import { routingAnswer, type HubAccount, type HubRead } from "../routing/answer";
import { PAGE_SPANS, closedWeek, spendAnswer, spendDay, type PageSpan } from "../spend/answer";
import { isHandle, readVendorIdentity, type IdentityProvider } from "./identity";
import { accountHandle, accountKey } from "../lib/account-handle";
import { readHandReading } from "./hand-reading";
import { readAgyFile, refreshAgy, type AgyRefresh } from "../usage/agy-quota";
import { usageSummary } from "./usage-api";
import { assetResponse, textBody } from "./http-text";
import { readCache, readHeaders } from "./read-cache";
import { readVendorSnapshot } from "./vendors";
import { readVendorsWithHistory, startVendorCollection, type Collected } from "./vendor-history";
import { localVendorSource } from "./vendor-sources";
import { creditsSource, type CreditsAnswer } from "./credits-source";
import { readVendorInbox } from "../usage/vendor-queue";
import { FRESH_MINUTES, seasonalPath, type Observation as Reading } from "../forecast/seasonal";
import { RESET_TOLERANCE_MS, roughPath } from "../forecast/rough";
import { liveClaudeHistory } from "../forecast/history";
import { dashboardPrediction } from "./claude-prediction";
import { measuredFor, readScores } from "../forecast/scores";
import { LIMITS, PACE_WINDOW, agents, agentsBoth, agentsNowSQL, agentsSpanSQL, heartbeatSQL, clockSQL,
  paceSQL, paceRowsWithin, PACE_LOOKBACKS, lookbackKey, paceWindowWords, type PaceLookback, historySQL, history as quotaHistory, weeklyGaps, spendSpanSQL, spend, meter, pace, outlook, resetGain,
  samplesFrom, labeller, toMs, meterRequestsSQL, REQUEST_LOOKBACK_MS, TOKEN_SPANS, AGENT_SPANS, SPEND_SPANS,
  SESSION_KEEP_DAYS, isSpan, bucketSQL, momentSQL, spanBuckets, spanStartSQL, type TokenSpan, type AgentSpan, type SpendSpan } from "./overview";
import { SPEND_ALL_SPANS, SPEND_BUCKET, spendAll, spendDays, spendMetaSQL, spendRowsSQL, type SpendAllSpan, type SpendMeta,
  type SpendQueryRow } from "./spend";
import { arrangement, cappedUntil, outsideDelta, sessionsSQL, meterCapped } from "./advice";
import { israelClock } from "./israel-time";
import { movedTo, viewFor, type View } from "./page";
import { spillEnabled } from "../fable/core";
import { readResets } from "../fable/reset-ledger";
import { status } from "../fable/status";
import {
  existsSync, readFileSync, mkdirSync, readdirSync, writeFileSync, renameSync, chmodSync, statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { createHmac, timingSafeEqual } from "node:crypto";
import { currentQuota, defaults, drainRank, hasWeekly, intent, plan, usesResetOrder, type Observation, type State } from "../fable/core";
import { currentReadings } from "../fable/current-readings";
import { claudeReading } from "../usage/claude-meter";
import { type ExecutorHub, locked, statePath } from "../fable/io";
import { applyRouting, routingHub } from "../fable/routing";
import { eventPath } from "../fable/storage";
import type { ResetState } from "../fable/reset";
import { loadEnvFiles } from "../lib/env";
import { labelHash } from "../lib/hash";
import { writeErr } from "../lib/egress";
import { ClickHouse } from "../lib/clickhouse";
import { ReadQueue } from "../lib/read-queue";
import { m4Usage, toolRows, claudeUseSQL, type M4Snapshot } from "./tools";
import { m4ThreadSource } from "./m4-threads";
import { t3ThreadSource, threadName, type T3Thread } from "./threads";
const STALE_MS = 300000;
const FABLE_MODEL = "claude-fable-5-2";
const RETIRED_POSTS = new Set(["/api/switch", "/api/non-fable-spill", "/api/reset-pressed", "/api/resets"]);
export const coverage = [
  "M4 direct mode (~/.config/tokenlayer/direct.json, blank base URL)",
  "Claude apps and claude.ai",
  "api/<model> paid-key traffic",
];
/** The event log's "who", in words: a dashboard login is the viewer acting from this page; no "who" is the
 * fable controller (its own schedule or the `fable` command); anything else is named as written. */
export function whoWords(who: unknown, logins: string[]) {
  if (typeof who !== "string" || !who.trim()) return "the controller";
  if (who === "dashboard") return "you, from this page";
  if (logins.includes(who)) return "you, from this page";
  if (who === "proof") return "a proof run";
  return who;
}
/** Selector priority descending, then Go's Auth.ID byte order. Never expose IDs to clients. */
export function selectorRanks(credentials: Pick<Observation, 'id' | 'priority'>[]) {
  return new Map(credentials.slice()
    .sort((a,b) => (b.priority ?? 0) - (a.priority ?? 0) || Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)))
    .map((c,i) => [c.id,i]));
}

export function quota(q: Observation["quota"], window: string) {
  const signals = Object.fromEntries(
    Object.entries(q?.signals ?? {}).map(function callback1([k, v]) {
      return [k.toLowerCase(), v];
    }),
  );
  const prefix = "anthropic-ratelimit-unified-" + window + "-";
  const raw = signals[prefix + "utilization"];
  return {
    utilization: raw === undefined ? null : Number(raw),
    status: String(signals[prefix + "status"] ?? "UNKNOWN").toLowerCase(),
    reset: (signals[prefix + "reset"] ?? null) as string | null,
    observed_at: q?.observed_at ?? null,
    // Like the controller's planner (#254), a reading more than 60 s in the future is not current either.
    stale: !q?.observed_at || Date.now() - Date.parse(q.observed_at) > STALE_MS || Date.parse(q.observed_at) - Date.now() > 60_000,
  };
}
/** The hub's reading, or the controller's in the same shape, by the choice every other output makes (`claudeReading`).
 * A reading of the controller's whose reset has passed comes worked out (0%, the next reset): the Routing page shows the
 * number as it is. `idle`: the week has not begun. */
function orOwn(q: ReturnType<typeof quota>, m: ReturnType<typeof currentReadings>["weekly"]): ReturnType<typeof quota> & { idle?: true } {
  const now = Date.now();
  const r = claudeReading({ utilization: q.utilization, status: q.status, reset: toMs(q.reset), observedAt: toMs(q.observed_at) }, m, now);
  if (r.source === "header" || !r.basis) return q;
  return { utilization: r.utilization, status: r.status, reset: r.reset === null ? null : String(r.reset / 1000),
    observed_at: new Date(r.observedAt!).toISOString(), stale: now - r.observedAt! > STALE_MS, ...(r.reset === null ? { idle: true } : {}) };
}
/** Whether Fable's own limit keeps Fable off this account now, by asking the controller's real plan(), so the dashboard
 * never decides for itself which refusal still counts. The account is asked about with its other limits taken away, so the
 * answer also holds while the whole account is out for a shorter time. The question depends on the rule in force.
 * Reset order: would the first account hand Fable to this one by exclusion or, for its last model, by priority?
 * Fixed split: does Fable leave this account? */
export function fableLimited(s: State, raw: Observation, timed: boolean, now = Date.now()): boolean | null {
  const c = currentQuota(s, raw, now), signals = Object.fromEntries(Object.entries(c.quota?.signals ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const id = "beside:" + c.id, soon = String(Math.floor(now / 1000) + 1), p = "anthropic-ratelimit-unified-";
  const beside: Observation = { ...c, id, name: id, auth_index: id, email: id, status: "active", disabled: false, unavailable: false,
    quota_blocked: false, next_retry_after: undefined, last_weekly: undefined, model_quotas: {},
    cooldowns: timed ? [{ scope: "model", model_key: FABLE_MODEL, retry_at: new Date(now + 3_600_000).toISOString() }] : [],
    quota: { observed_at: new Date(now).toISOString(), signals: { [p + "7d-utilization"]: "0", [p + "7d-status"]: "allowed",
      [p + "7d-reset"]: soon, [p + "5h-utilization"]: "0", [p + "5h-status"]: "allowed", [p + "5h-reset"]: soon } } };
  // The week reads as open, the five-hour window is dropped, and so is a general status that speaks for either of them.
  if (signals[p + "7d-utilization"] !== undefined) signals[p + "7d-utilization"] = "0";
  if (signals[p + "7d-status"] !== undefined) signals[p + "7d-status"] = "allowed";
  const general = /^(5h|five_hour|7d|seven_day)$/i.test(signals[p + "representative-claim"] ?? "") ? ["representative-claim", "status", "reset", "utilization"] : [];
  for (const k of ["5h-status", "5h-reset", "5h-utilization", ...general]) delete signals[p + k];
  const own: Observation = { ...c, status: "active", disabled: false, unavailable: false, quota_blocked: false, next_retry_after: undefined,
    last_weekly: undefined, cooldowns: [], quota: c.quota && { ...c.quota, signals } };
  const asked: State = { ...s, mode: "partition", fableSplit: timed ? "reset-first" : "fable-on-a", fableAccount: timed ? id : c.id, recovery: {},
    baseline: Object.fromEntries([own, beside].map(x => [x.id, { schemaVersion: 2, provenance: "dashboard", id: x.id, name: x.name,
      auth_index: x.auth_index, email: x.email, excluded_models: null, priority: null, models: [FABLE_MODEL] }])) as State["baseline"] };
  if (timed && drainRank(asked, own, now).rank === 2) return null;
  const answer = plan(asked, [own, beside], now);
  if (answer.applied !== "ON") return null;
  return timed ? !(answer.desired[id]!.excluded_models?.includes(FABLE_MODEL) || answer.desired[id]!.priority === 50) : answer.desired[c.id]!.priority === 50;
}
// Quota readings land in proxy_usage.ratelimit (the drain stores every response's headers).
// No per-credential snapshot table exists; this is the only quota history.
export const burnSQL = `SELECT credential, window, toStartOfFifteenMinutes(at) AS ts, max(u) AS utilization
 FROM (SELECT credential, ts AS at, w.1 AS window, toFloat64OrNull(ratelimit[w.2]) AS u
 FROM tokenlayer.proxy_usage
 ARRAY JOIN [('weekly', 'anthropic-ratelimit-unified-7d-utilization'),
 ('fable', 'anthropic-ratelimit-unified-7d_oi-utilization')] AS w
 WHERE ts >= now() - INTERVAL 6 HOUR AND provider = 'claude')
 WHERE u IS NOT NULL
 GROUP BY credential, window, ts ORDER BY credential, window, ts
 SETTINGS max_execution_time=10`;
/** Tokens per bar for the Routing chart. `hour` is the bar's start in UTC ("YYYY-MM-DD hh:mm:ss"): the hour itself on
 * 48 h, or the Israel-clock six hours / day on 7 d and 30 d. */
/** `at`: the bars are those of this moment on the asker's clock, up to it; without one, the store's own. */
export function metricsSQL(span: TokenSpan, at?: number) {
  const spec = TOKEN_SPANS[span];
  const when = at === undefined ? `ts >= ${spanStartSQL(spec)}` : `ts >= ${momentSQL(spanBuckets(spec, at)[0]!)} AND ts <= ${momentSQL(at)}`;
  const bar = spec.bucketHours === 1 ? "toStartOfHour(ts)" : `toTimeZone(${bucketSQL("ts", spec.bucketHours)}, 'UTC')`;
  return `SELECT credential, model, ${bar} AS hour, count() AS requests,
 sum(total_tokens) AS tokens, countIf(status_code=429) AS errors429
 FROM tokenlayer.proxy_usage FINAL
 WHERE ${when}
 GROUP BY credential, model, hour ORDER BY hour
 SETTINGS max_execution_time=10`;
}
/** A long span changes slowly: its read is shared for longer than the 48 h chart's (Routing reads every 30 s). */
export const METRICS_TTL: Record<TokenSpan, number> = { "48h": 15_000, "7d": 60_000, "30d": 120_000 };
export function createHandler(o: {
  logins: string[];
  origin: string;
  secret: string;
  hub: ExecutorHub;
  ch: Pick<ClickHouse, "queryJSON"> & Partial<Pick<ClickHouse, "insert">>;
  fableAccount?: string;
  path?: string;
  events?: string;
  page?: (token: string, view: View, copies: string) => string;
  /** The M4's usage.json, cached (tests inject a fixture reader). */
  m4?: () => Promise<M4Snapshot>;
  vendors?: typeof readVendorSnapshot;
  warmLimits?: boolean;
  // Off in tests that count what the limits ask the store for: the average weeks ask for five weeks more, once a day.
  averageWeek?: boolean;
  /** Read the agents' closed days at start, so the first visitor does not wait for them. */
  warmAgents?: boolean;
  identityKey?: Buffer | string | null;
  /** Explicit reveal only. */
  vendorIdentity?: (provider: IdentityProvider, handle: string) => Promise<string | null>;
  vendorSnapshot?: () => ReturnType<typeof readVendorSnapshot>;
  handReading?: () => ReturnType<typeof readHandReading>;
  /** agy usage --json, read on this Mac every 10 minutes (docs/agy-quota.md); tests inject a fixture. */
  agyQuota?: () => ReturnType<typeof readAgyFile>;
  /** Refresh usage for Antigravity: one locked agy usage --json run (docs/agy-quota.md); tests inject a fixture. */
  agyRefresh?: () => Promise<AgyRefresh>;
  /** One vendor collection that starts after the call, so a reading agy just wrote is in the history the limits are worked
   * out from. It says which of agy's readings the history holds now. Refresh waits for it at most `collectLimit` ms (8 s). */
  collectVendors?: () => Promise<Collected>;
  /** What is left of the free API credits; only a real start reads them (credits-source.ts). */
  apiCredits?: (now: number) => Promise<CreditsAnswer>;
  collectLimit?: number;
  /** Claude session id → T3 thread, read-only from this Mac's T3 state (tests inject a fixture). */
  m4Threads?: ReturnType<typeof m4ThreadSource>;
  t3Threads?: () => Map<string, T3Thread> | null;
  /** The weekly forecast backtest's last result (src/forecast/weekly.ts); tests inject a fixture. */
  forecastScores?: () => ReturnType<typeof readScores>;
}) {
  const forecastScores = o.forecastScores ?? (() => readScores());
  // The hour-of-week history (src/forecast/history.ts): the weekly check's readings, read in full every 15 minutes and
  // topped up with newly ingested rows on each overview, so the line served now is the one the check would replay.
  const liveClaude = liveClaudeHistory(o.ch);
  const m4Threads = o.m4Threads ?? m4ThreadSource();
  const cache = readCache();
  const overviewCache = readCache();
  const limits = limitsAnswer(o.ch, { observations: () => o.hub.observations(), who: claudeWho, state: load,
    ranks: selectorRanks, quota, model: FABLE_MODEL, snapshot: o.vendorSnapshot ?? o.vendors,
    events: o.events || (o.warmLimits && !o.path) ? () => history().events : undefined }, o.warmLimits, o.averageWeek);
  const agentsPage = agentsAnswer(o.ch, o.warmAgents);
  const routingPage =routingAnswer(o.ch, { hub: routeRead, limits, tokensSQL: metricsSQL, nameThreads(rows) {
    const threads = t3Threads(), m4 = rows.some(row => row.machine === "m4") ? m4Threads() : undefined;
    return rows.map(row => threadName(row, threads, "m1", m4));
  } });
  const spendPage = spendAnswer(o.ch);
  let usageLast: { at: number; body: string } | null = null;
  /** The shared read, tagged with the refresh generation it started in. A Refresh usage bumps the generation: an older read
   * still answers its own callers, but no longer publishes usageLast or takes on callers that arrive after the refresh. */
  let usageRead: { gen: number; read: Promise<{ at: number; body: string }> } | null = null;
  let usageGen = 0;
  let overviewState = "";
  /** The Antigravity refresh in progress: overlapping clicks, from any tab, share it. */
  let agyRefreshing: Promise<AgyRefresh & { stored?: boolean }> | null = null;
  /** The state file's identity: a rename-on-save changes the inode and mtime; a missing file reads as "none". */
  const stateSignature = () => { try { const st = statSync(path); return `${st.ino}:${st.mtimeMs}:${st.size}`; } catch { return "none"; } };
  const t3Threads = o.t3Threads ?? t3ThreadSource();
  const m4 = o.m4 ?? m4Usage();
  const path = o.path ?? statePath();
  const observations = new Map<string, { at: number; weekly: number | null; fable: number | null }>();
  const outside = new Map<string, { at: string; delta: number; window: string }[]>();
  const outsidePath = join(dirname(path), "outside-use.json");
  if (existsSync(outsidePath)) {
    // Display-only history: a corrupt file must never stop the dashboard from starting.
    try {
      const stored = JSON.parse(readFileSync(outsidePath, "utf8"));
      for (const [key, value] of stored.observations ?? []) observations.set(key, value);
      for (const [key, value] of stored.outside ?? []) outside.set(key, value.slice(-20));
    } catch {
      observations.clear();
      outside.clear();
    }
  }
  function persistOutside() {
    mkdirSync(dirname(outsidePath), { recursive: true });
    const temp = outsidePath + ".tmp";
    writeFileSync(temp, JSON.stringify({ observations: [...observations], outside: [...outside] }), { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, outsidePath);
  }
  function load(): ResetState {
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : defaults();
  }
  function publicState(s: ResetState) {
    return { ...intent(s), requested: intent(s.requested), applied: s.applied, reason: s.reason, thresholds: s.thresholds,
      resets: readResets(s.resets), resetOps: s.resetOps && Object.fromEntries(
        Object.entries(s.resetOps).map(([op, r]) => [op, { account: r.account, recovery: r.recovery, hint: r.hint }])) };
  }
  function token(login: string) {
    return createHmac("sha256", o.secret).update(login).digest("hex");
  }
  const maskKey = o.identityKey === undefined ? o.secret : o.identityKey;
  /** What the Spend page calls this login's copies in the browser's store: the same after a restart, and it says nothing
   * of the login. Empty without the key kept on disk; the page then keeps no copy. */
  const copyName = (login: string) => maskKey ? createHmac("sha256", maskKey).update("page copies\0" + login).digest("hex").slice(0, 16) : "";
  function claudeHandle(c: Observation, now = Date.now()) {
    const signedIn = !authBlocked(c, now) && ["active", "error", "pending", "refreshing"].includes(c.status ?? "");
    if (!maskKey || !c.auth_index || c.disabled || !signedIn) return null;
    return accountHandle(maskKey, ["hub-claude", c.auth_index], c.email);
  }
  function claudeWho(obs: Observation[]): Who {
    const label = labeller(obs.map(c => c.email));
    return Object.fromEntries(obs.map(c => [labelHash(c.auth_index), { name: label(c.email), handle: claudeHandle(c) }]));
  }
  function history() {
    const p = o.events ?? eventPath();
    let text: string;
    try {
      text = readFileSync(p, "utf8");
    } catch (error) {
      // A missing log is normal. For other read errors the number lost is unknown.
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? { events: [] } : { events: [], skippedEvents: null };
    }
    const lines = text.trim().split("\n").filter(Boolean).slice(-50);
    const events = lines.flatMap(line => {
      let value;
      try { value = JSON.parse(line); } catch { return []; }
      if (!value || typeof value !== "object" || Array.isArray(value)) return [];
      const { index, auth_index, baseline, ...entry } = value;
      return [{ ...entry, actor: whoWords(entry.who, o.logins) }];
    });
    const skippedEvents = lines.length - events.length;
    return skippedEvents ? { events, skippedEvents } : { events };
  }
  function routingState(s: ResetState) {
    return { state: publicState(s), requested: s.requested, applied: s.applied,
      reason: s.reason, ...history(), coverage, routing: s.policy };
  }
  return async function handle(r: Request, server?: { timeout(r: Request, seconds: number): void }): Promise<Response> {
    const login = r.headers.get("Tailscale-User-Login") ?? "";
    function jsonHeaders() {
      return new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff" });
    }
    function json(data: unknown, status = 200) {
      return textBody(JSON.stringify(data))(r, jsonHeaders(), status);
    }
    if (!login || !o.logins.includes(login)) return json({ error: "Forbidden" }, 403);
    const u = new URL(r.url);
    if (r.method === "POST") {
      const actual = Buffer.from(r.headers.get("X-CSRF-Token") ?? "");
      const wanted = Buffer.from(token(login));
      if (
        r.headers.get("Origin") !== o.origin ||
        actual.length !== wanted.length ||
        !timingSafeEqual(actual, wanted)
      )
        return json({ error: "Forbidden" }, 403);
      if (u.pathname === "/api/identity") {
        const body = await r.json().catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body) ||
          !["claude", "codex", "cursor", "antigravity"].includes(body.provider) ||
          Object.keys(body).some(k => !["provider", "handle"].includes(k)))
          return json({ error: "Invalid identity selection" }, 400);
        const unavailable = () => json({ status: "unavailable" });
        if (!isHandle(body.handle) || body.provider === "antigravity") return unavailable();
        try {
          if (body.provider === "claude") {
            const obs = await o.hub.observations();
            const matches = obs.filter(c => claudeHandle(c) === body.handle);
            return matches.length === 1 ? json({ status: "available", email: matches[0]!.email }) : unavailable();
          }
          const read = o.vendors ?? o.vendorSnapshot ?? readVendorSnapshot;
          const selected = async () => {
            const snapshot = await read();
            const row = "vendors" in snapshot ? snapshot.vendors?.[body.provider as IdentityProvider] : null;
            return row?.account_handle === body.handle;
          };
          if (!await selected()) return unavailable();
          const email = await (o.vendorIdentity ?? readVendorIdentity)(body.provider, body.handle);
          return email && await selected() ? json({ status: "available", email }) : unavailable();
        } catch { return unavailable(); }
      }
      if (u.pathname === "/api/refresh") {
        const body: unknown = await r.json().catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).join() !== "provider" ||
          (body as { provider: unknown }).provider !== "antigravity")
          return json({ error: "Refresh usage reads Antigravity only." }, 400);
        // agy can take up to its 30 s deadline, longer than Bun's 10 s idle limit for a silent response.
        server?.timeout(r, 60);
        const joined = agyRefreshing !== null;
        agyRefreshing ??= (o.agyRefresh ?? (() => refreshAgy()))().then(async result => {
          if (result.outcome !== "read" || !o.collectVendors) return result;
          // A slow store never holds Refresh back: `stored: false` says the reading comes with the next minute's collection.
          // A collection can end well without it (agy's file unreadable at that moment), so it is asked for this very reading.
          const limit = Promise.withResolvers<boolean>(), timer = setTimeout(() => limit.resolve(false), o.collectLimit ?? 8_000);
          const holds = (c: Collected) => c.agy !== null && c.agy === result.read_at;
          const stored = await Promise.race([o.collectVendors().then(holds, () => false), limit.promise]);
          clearTimeout(timer);
          return { ...result, stored };
        }).finally(() => {
          agyRefreshing = null;
          // The next read of either route goes back to the file this run wrote.
          cache.drop(key => JSON.parse(key)[1] === "/api/vendors");
          usageGen++;
          usageLast = null;
        });
        try {
          const result = await agyRefreshing;
          return json({ ...result, joined: joined ? "click" : result.joined });
        } catch { return json({ error: "Refresh usage could not run." }, 503); }
      }
      if (RETIRED_POSTS.has(u.pathname)) return json({ error: "This dashboard action has been retired." }, 410);
      if (u.pathname === "/api/fable-split") {
        const body: unknown = await r.json().catch(() => null);
        if (!body || typeof body !== "object" || !("mode" in body) || Object.keys(body).length !== 1)
          return json({ error: "Choose whether to turn the Fable split on or off." }, 400);
        const { mode } = body;
        if (mode !== "off" && mode !== "partition")
          return json({ error: "Choose whether to turn the Fable split on or off." }, 400);
        // When it was over, on this clock: what was read of the hub before that is the order of before. `applied`: what the hub
        // confirmed; without it nobody knows the order until the hub is read again.
        const over = (answer: Response, applied?: string) => {
          const done = mode === "off" ? applied === "OFF" : ["ON", "ON_WAIT_AT_CAP", "DEGRADED"].includes(applied ?? "");
          answer.headers.set("X-Tokenlayer-At", String(routingPage.switched(done ? mode === "off" : null)));
          return answer;
        };
        try {
          const { answer, applied } = await locked(async () => {
            const s = await applyRouting(load(), mode, o.hub, {
              account: o.fableAccount, path, events: o.events, who: "dashboard",
              ch: o.ch.insert ? { insert: o.ch.insert.bind(o.ch) } : undefined,
            });
            return { answer: json(routingState(s)), applied: s.applied };
          }, path);
          return over(answer, applied);
        } catch {
          return over(json({ error: "The hub could not confirm the change." }, 503));
        }
      }
    }
    try {
      if (r.method === "GET") {
        if (u.pathname === "/api/identity") return json({ error: "Use explicit reveal" }, 405);
        const asset = assetResponse(r, u);
        if (asset) return asset;
        // Each view has its own document and login-bound CSRF token.
        const moved = movedTo(u.pathname, u.searchParams);
        if (moved) return new Response(null, { status: 302, headers: { Location: moved, "Cache-Control": "no-store" } });
        const view = u.pathname.startsWith("/api/") ? null : viewFor(u.pathname) ?? "missing";
        if (view) {
          const html = o.page?.(token(login), view, copyName(login)) ??
            `<meta name="csrf-token" content="${token(login)}"><h1>Fable dashboard API</h1>`;
          const headers = new Headers({ "Content-Type": "text/html", "Cache-Control": "no-store",
            "Content-Security-Policy":
              "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'" });
          return textBody(html)(r, headers, view === "missing" ? 404 : 200);
        }
        async function cached(window: string, ttl: number, read: () => Promise<unknown>, store = cache) {
          const key = JSON.stringify([login, u.pathname, window]);
          const { body, ...copy } = await store.get(key, ttl, r.headers.get("X-Tokenlayer-Refresh") === "1", read);
          return body(r, readHeaders(jsonHeaders(), copy));
        }
        if (u.pathname === "/api/state") return json(routingState(await status(load(), o.hub)));
        if (u.pathname === "/api/accounts") return json(await accounts(true));
        if (u.pathname === "/api/limits") {
          server?.timeout(r, 20);
          const asked = u.searchParams.getAll("before"), again = r.headers.get("X-Tokenlayer-Refresh") === "1";
          if (asked.length) {
            const before = asked.length === 1 && /^\d{1,15}$/.test(asked[0]!) ? Number(asked[0]) : NaN;
            return isBefore(before, Date.now()) ? json(await limits.earlier(before, again)) : json({ error: "Invalid before" }, 400);
          }
          const [answer, api] = await Promise.all([limits(again), o.apiCredits?.(Date.now())]);
          const response = json(api ? { ...answer, api } : answer);
          if (limits.working()) response.headers.set("X-Tokenlayer-Pending", "1");
          return response;
        }
        if (u.pathname === "/api/agents-page") {
          server?.timeout(r, 20);
          const response = json(await agentsPage(r.headers.get("X-Tokenlayer-Refresh") === "1"));
          if (agentsPage.working()) response.headers.set("X-Tokenlayer-Pending", "1");
          if (agentsPage.old()) response.headers.set("X-Tokenlayer-Old", "1");
          return response;
        }
        if (u.pathname === "/api/routing-page") {
          // `?projects=30d`: with the one part that is only read when somebody looks at it.
          const asked = u.search.slice(1), long = asked === "projects=30d";
          if (asked && !long) return json({ error: "Invalid projects" }, 400);
          server?.timeout(r, 20);
          const came = Date.now(), response = json(await routingPage(r.headers.get("X-Tokenlayer-Refresh") === "1", long));
          response.headers.set("X-Tokenlayer-At", String(came)); // when it was asked, on this clock: the page's may be wrong
          if (routingPage.working(long)) response.headers.set("X-Tokenlayer-Pending", "1");
          return response;
        }
        if (u.pathname === "/api/spend-page") {
          server?.timeout(r, 30);
          const asked = [...u.searchParams], again = r.headers.get("X-Tokenlayer-Refresh") === "1";
          const [key, value] = asked.length === 1 ? asked[0]! : asked.length ? ["", ""] : ["span", "week"];
          const week = key === "week" ? closedWeek(value, Date.now()) : null;
          const day = key === "day" ? spendDay(value, Date.now()) : null;
          if (!day && !week && !(key === "span" && Object.hasOwn(PAGE_SPANS, value)))
            return json({ error: key === "week" ? "Invalid week" : "Invalid span" }, 400);
          try {
            const { answer, old } = await (day ? spendPage.day(day, again) : week ? spendPage.week(week, again) : spendPage.span(value as PageSpan, again));
            const response = json(answer);
            if (old) response.headers.set("X-Tokenlayer-Old", "1");
            return response;
          } catch { return json({ error: "Spend source unavailable" }, 503); }
        }
        if (u.pathname === "/api/metrics") {
          const window = u.searchParams.get("window") ?? "48h";
          if (!isSpan(Object.keys(TOKEN_SPANS) as TokenSpan[], window)) return json({ error: "Invalid window" }, 400);
          return await cached(window, METRICS_TTL[window], async () => {
            const spec = TOKEN_SPANS[window];
            const [rows, freshness] = await Promise.all([
              o.ch.queryJSON<{ credential: string }>(metricsSQL(window)).then(joinAccounts),
              // first_at: where the hub's records begin, so a span reaching past it says so instead of drawing zeros.
              o.ch.queryJSON("SELECT max(ts) AS last_at, min(ts) AS first_at FROM tokenlayer.proxy_usage SETTINGS max_execution_time=5"),
            ]);
            // The metrics response names the bucket width and count for clients drawing their own bars.
            return { rows, freshness, span: { id: window, bucket_hours: spec.bucketHours, bars: spec.hours / spec.bucketHours } };
          });
        }
        if (u.pathname === "/api/sessions") {
          const window = u.searchParams.get("window") ?? "3h";
          if (!["3h", "24h"].includes(window)) return json({ error: "Invalid window" }, 400);
          return await cached(window, 15_000, async () => {
            const [rows, obs] = await Promise.all([
              o.ch.queryJSON<any>(sessionsSQL(window === "24h" ? 24 : 3)), o.hub.observations(),
            ]);
            const label = labeller(obs.map(c => c.email));
            const threads = t3Threads();
            const m4 = rows.some((row: any) => row.machine === "m4") ? m4Threads() : undefined;
            return { window, rows: rows.map(row => {
              const accounts: string[] = row.credentials.map((hash: string) =>
                obs.find(c => labelHash(c.auth_index) === hash)?.email ?? "Unmapped credential");
              return { ...row, sessionFile: resolveSession(row.session_id), accounts,
                accountLabels: accounts.map(a => a === "Unmapped credential" ? a : label(a)), name: threadName(row, threads, "m1", m4) };
            }) };
          });
        }
        // Section reads have one span and no pace window. Keep ambiguous requests out of the cache.
        const section = u.searchParams.get("section");
        function matchesSection(spanKey: string) {
          return u.searchParams.getAll("section").length === 1 &&
            ["agents", "spend", "span", "window"].every(k => u.searchParams.getAll(k).length <= (k === spanKey ? 1 : 0));
        }
        if (u.pathname === "/api/overview") {
          const window = u.searchParams.get("window") ?? "3h";
          if (!Object.hasOwn(PACE_LOOKBACKS, window)) return json({ error: "Invalid window" }, 400);
          // Agents per Mac and Spend by project ask for their own span; each span is its own cache entry.
          const agentSpan = u.searchParams.get("agents") ?? "7d", spendSpan = u.searchParams.get("spend") ?? "week";
          if (!isSpan(Object.keys(AGENT_SPANS) as AgentSpan[], agentSpan) || !isSpan(SPEND_SPANS, spendSpan))
            return json({ error: "Invalid span" }, 400);
          if (section !== null) {
            if ((section !== "agents" && section !== "spend") || !matchesSection(section))
              return json({ error: "Invalid section" }, 400);
            if (section === "agents") return await cached(`agents|${agentSpan}`, 20_000, async () => {
              const agents = await macs(true, agentSpan, true);
              return { as_of: agents.as_of, agents };
            });
            return await cached(`spend|${spendSpan}`, 20_000, async () => {
              const [clock, rows] = await Promise.all([o.ch.queryJSON<{ now: unknown }>(clockSQL),
                o.ch.queryJSON<Parameters<typeof spend>[0][number]>(spendSpanSQL(spendSpan))]);
              const now = storeTime(clock[0]?.now);
              return { as_of: new Date(now).toISOString(), spend: spend(rows, now, spendSpan) };
            });
          }
          // The controller writes the state file outside this process; a changed file retires every cached overview.
          const sig = stateSignature();
          if (sig !== overviewState) { overviewCache.clear(); overviewState = sig; }
          return await cached(`${window}|${agentSpan}|${spendSpan}`, 20_000,
            () => overview(PACE_LOOKBACKS[window as PaceLookback], false, { agents: agentSpan, spend: spendSpan }), overviewCache);
        }
        if (u.pathname === "/api/spend") {
          // Spend by project across every app, from the durable daily history (src/dashboard/spend.ts).
          const span = u.searchParams.get("span") ?? "week";
          if (!isSpan(SPEND_ALL_SPANS, span)) return json({ error: "Invalid span" }, 400);
          if (section !== null) {
            if (section !== "spend" || !matchesSection("span")) return json({ error: "Invalid section" }, 400);
            return await cached(`spend|${span}`, 20_000, () => spendRead(span, true));
          }
          return await cached(span, 20_000, () => spendRead(span));
        }
        if (u.pathname === "/api/agents") {
          // `stale` and `heartbeat_result` mean what they mean in /api/overview: a recent beat can still report a failure.
          const data = await macs(false);
          return json({ as_of: data.as_of, macs: data.macs.map(m => ({ mac: m.mac,
            running_now: m.running_now, last_hour: m.last_hour, heartbeat_age_s: m.heartbeat_age_s,
            heartbeat_result: m.heartbeat_result, stale: m.stale })) });
        }
        if (u.pathname === "/api/usage") {
          // BrainBar's read (src/dashboard/usage-api.ts, docs/dashboard-data.md). Its own short cache never replays an
          // old body after a failed read: a failure is a 503, so no consumer is handed yesterday's numbers as current.
          const force = r.headers.get("X-Tokenlayer-Refresh") === "1";
          if (!usageLast || force || Date.now() - usageLast.at >= 20_000) {
            if (usageRead?.gen !== usageGen) {
              const read = (async () => {
                const [ov, snap, hand, agy] = await Promise.all([overview(24, true),
                  (o.vendors ?? o.vendorSnapshot ?? readVendorSnapshot)(), (o.handReading ?? readHandReading)(),
                  (o.agyQuota ?? readAgyFile)()]);
                const ledger = readResets(load().resets, Date.parse(ov.as_of));
                return { at: Date.now(), body: JSON.stringify(usageSummary({ now: Date.parse(ov.as_of),
                  accounts: Array.isArray(ov.accounts) ? ov.accounts : null, burn: Array.isArray(ov.burn) ? ov.burn : null,
                  resets: (key: string) => ledger?.[key], routing: ov.routing,
                  vendors: ("vendors" in snap ? snap.vendors : null) ?? null, hand, agy })) };
              })();
              const mine = usageRead = { gen: usageGen, read };
              read.finally(() => { if (usageRead === mine) usageRead = null; }).catch(() => {});
            }
            const mine = usageRead!;
            try {
              const done = await mine.read;
              if (mine.gen !== usageGen) return textBody(done.body)(r, jsonHeaders());
              usageLast = done;
            }
            catch { return json({ error: "Usage source unavailable" }, 503); }
          }
          return textBody(usageLast.body)(r, jsonHeaders());
        }
        if (u.pathname === "/api/vendors") {
          return await cached("", 25_000, async () => {
            const agy = o.agyQuota ?? readAgyFile;
            const [snapshot, hand_reading, agy_quota] = await Promise.all([
              o.vendors ? o.vendors() : readVendorsWithHistory(o.ch, o.vendorSnapshot, agy, forecastScores),
              (o.handReading ?? readHandReading)(),
              // An injected snapshot reader (tests) carries no recorded agy lines; the file itself still shows.
              o.vendors ? agy() : null,
            ]);
            const withAgy = agy_quota ? { ...snapshot, agy_quota } : snapshot;
            return hand_reading ? { ...withAgy, hand_reading } : withAgy;
          });
        }
        if (u.pathname === "/api/burn") return json(await burn());
        if (u.pathname === "/api/tools") return await cached("", 25_000, tools);
        if (u.pathname === "/api/recommendation") {
          const current = await accounts(true);
          return json({ arrangement: arrangement(current),
            recommendations: current.map(c => recommend(c)) });
        }
      }
      if (!["GET", "POST"].includes(r.method))
        return new Response(JSON.stringify({ error: "Method not allowed" }),
          { status: 405, headers: { Allow: "GET, POST" } });
      return json({ error: "Not found" }, 404);
    } catch {
      return json(
        { error: "Dashboard operation unavailable; retry with the same operation id" },
        503,
      );
    }
  };
  async function joinAccounts<
    T extends {
      credential: string;
    },
  >(rows: T[]) {
    const obs = await o.hub.observations();
    const emails = new Map(
      obs.map(function callback7(c) {
        return [labelHash(c.auth_index), c.email];
      }),
    );
    return rows.map(function callback8(r) {
      return { ...r, account: emails.get(r.credential) ?? "Unmapped credential" };
    });
  }
  /** #245's rule for the Routing page: the hub refreshes an account's reading only when that account serves a request, so
   * a reading older than STALE_MS is HELD, not stale, when no relevant request (any Claude request for the weekly
   * reading, a Fable request for the Fable one) has gone through the hub to it since. A held reading is true until its
   * reset; it must not make the page suggest undoing the split. A failed count proves nothing: the reading stays stale. */
  async function holdIdle<T extends { weekly: ReturnType<typeof quota>; fable: ReturnType<typeof quota> }>(
    list: T[], all: Observation[]): Promise<(T & { weekly: { held?: boolean }; fable: { held?: boolean } })[]> {
    const now = Date.now();
    const cut = list.map((a, i) => ({ credential: labelHash(all[i]!.auth_index), weekly: toMs(a.weekly.observed_at),
      fable: toMs(a.fable.observed_at) }));
    const old = (at: number) => Number.isFinite(at) && at <= now - STALE_MS && at >= now - REQUEST_LOOKBACK_MS;
    const eligible = cut.filter(c => c.credential && (old(c.weekly) || old(c.fable)))
      .map(c => ({ ...c, weekly: Number.isFinite(c.weekly) ? c.weekly : now, fable: Number.isFinite(c.fable) ? c.fable : now }));
    let rows: { credential: string; weekly_requests: number; fable_requests: number }[] | null = null;
    try {
      const sql = meterRequestsSQL(eligible, now);
      if (sql) rows = await o.ch.queryJSON<{ credential: string; weekly_requests: number; fable_requests: number }>(sql);
    } catch { rows = null; }
    if (!rows) return list;
    return list.map((a, i) => {
      const c = cut[i]!;
      if (!eligible.some(e => e.credential === c.credential)) return a;
      const row = rows!.find(r => r.credential === c.credential);
      const hold = (q: ReturnType<typeof quota>, at: number, n: number) =>
        q.stale && q.utilization !== null && old(at) && n === 0 && toMs(q.reset) > now ? { ...q, stale: false, held: true } : q;
      return { ...a, weekly: hold(a.weekly, c.weekly, Number(row?.weekly_requests ?? 0)),
        fable: hold(a.fable, c.fable, Number(row?.fable_requests ?? 0)) };
    });
  }
  /** The hub's accounts as this page shows them: without the readings a clear superseded. */
  function currentAccounts(s: ReturnType<typeof load>, all: Observation[]) {
    return all.map(c => currentReadings(s.recovery?.[c.id], c, Date.now()).shown);
  }
  /** What the controller's own rules read for each account, so the page can say why it goes first: whether it is out, its
   * next weekly and five-hour resets (epoch ms, null when unknown), and whether Fable's own limit keeps Fable off it. The
   * stored weekly history counts only in the modes in which the controller reads it, and a failed read counts as none there
   * too: the same condition as in `observe` (src/fable/io.ts), so change both together. */
  async function resetOrders(s: ResetState, all: Observation[]) {
    const now = Date.now(), known = (at: number) => Number.isFinite(at) ? at : null;
    const useHistory = s.mode === "manual" || s.mode === "auto";
    const read = await Promise.all(all.map(async raw => {
      const last_weekly = useHistory && !hasWeekly(raw.quota) ? await o.hub.lastWeekly?.(raw).catch(() => undefined) : undefined;
      const c = last_weekly ? { ...raw, last_weekly } : raw;
      return { c, rank: drainRank(s, c, now) };
    }));
    const timed = usesResetOrder({ ...s, mode: "partition" }, read.map(r => r.rank));
    return read.map(({ c, rank }) => ({ out: rank.rank === 2, week: known(rank.reset), five: known(rank.five),
      fable: fableLimited(s, c, timed, now) }));
  }
  /** What GET /api/routing-page needs of the hub, from one state file and one look at the hub: what `/api/state` and
   * `/api/accounts` read, without the latter's own notes on outside use (they are written to disk). Reads only. */
  async function routeRead(): Promise<HubRead> {
    const now = Date.now(), before = load(), s = await status(load(), o.hub), all = await o.hub.observations();
    const [catalogs, orders] = await Promise.all([Promise.all(all.map(c => o.hub.catalog(c.id))), resetOrders(before, all)]);
    const ranks = selectorRanks(all), who = claudeWho(all), ledger = readResets(before.resets, now), known = (v: unknown) => Number.isFinite(toMs(v)) ? toMs(v) : null;
    const accounts = all.map((c, i): HubAccount => {
      const key = labelHash(c.auth_index) || "account-" + i, order = orders[i]!, own = ledger?.[c.email ?? c.id];
      const retry = toMs(c.next_retry_after), count = own?.confirmedByEtan === true || own?.left === null && own.confirmedZero === true;
      const until = own?.expiresAt ? known(own.expiresAt) : null;
      return { key, name: who[key]?.name ?? "unnamed account", handle: who[key]?.handle ?? null, ids: [c.id, c.name, c.email, c.auth_index].filter((x): x is string => !!x),
        gone: c.disabled || c.status === "disabled" ? "disabled" : authBlocked(c, now) ? "signed-out" : null,
        models: catalogs[i]!, rank: ranks.get(c.id)!, out: order.out, fable: order.fable, week: order.week,
        pauses: [...(c.cooldowns ?? []).flatMap(x => {
          const at = toMs(x.retry_at), left = Number(x.remaining_seconds) || 0, wide = x.scope === "credential" || !x.scope && !x.model_key;
          return at > now || left > 0 ? [{ model: wide ? null : x.model_key ?? null, until: at > now ? at : now + left * 1000 }] : [];
        }), ...(c.quota_blocked || retry > now ? [{ model: null, until: retry > now ? retry : null }] : [])],
        five: fiveHourUntil(quota(currentQuota(before, c, now).quota, "5h"), now),
        saved: { left: !count ? null : own!.confirmedZero && own!.left === null ? 0 : own!.left, kind: own?.kind === "fable" || own?.kind === "weekly" ? own.kind : null,
          until: until !== null && until > now ? until : null, used: known(own?.lastUsedAt), checked: known(own?.checkedAt) } };
    });
    // `status` has compared the two already; this look at the hub came later, and a change can lie between them.
    const every = new Set(catalogs.flat()), desired = s.policy?.desired;
    const agree = !desired || all.every((c, i) => {
      const want = desired[c.id], has = new Set(catalogs[i]);
      return !want || (want.priority == null || c.priority === want.priority) && (Array.isArray(want.excluded_models) ? !want.excluded_models.some(m => has.has(m)) : [...every].every(m => has.has(m)));
    });
    const when = before.fableSplit === "fable-on-a" ? "split" : intent(before).fableSplit !== "reset-first" ? null : orders.some(x => x.week !== null || x.five !== null) ? "reset" : "no-clock";
    const home = all.findIndex(c => before.fableAccount && (c.email === before.fableAccount || c.id === before.fableAccount)), log = history();
    return { applied: s.applied, reason: s.reason, mode: s.mode, when, rule: s.applied === "OFF" ? "off" : s.applied === "UNKNOWN" ? null : s.mode === "partition" || s.mode === "drain" ? when : null,
      changing: !["OFF", "UNKNOWN"].includes(String(s.applied)) && !agree, fable: home < 0 ? null : accounts[home]!.key, accounts, events: log.events, lost: "skippedEvents" in log ? log.skippedEvents ?? null : 0 };
  }
  async function accounts(held = false) {
    const all = await o.hub.observations();
    const label = labeller(all.map(c => c.email));
    const state = load(), orders = await resetOrders(state, all);
    const list = await Promise.all(all.map(async function accountReadback(c, i) {
      // Outside use is measured between two hub readings, so it goes by every reading the hub took.
      const weekly = quota(c.quota, "7d"), fable = quota(c.model_quotas?.[FABLE_MODEL], "7d_oi");
      const at = Math.max(Date.parse(weekly.observed_at ?? ""), Date.parse(fable.observed_at ?? ""));
      const hash = labelHash(c.auth_index);
      const prior = observations.get(hash);
      if (Number.isFinite(at) && (!prior || at > prior.at)) {
        // Claim the interval before awaiting ClickHouse so concurrent GETs cannot sample it twice.
        observations.set(hash, { at, weekly: weekly.utilization, fable: fable.utilization });
        if (prior) {
          const rows = await o.ch.queryJSON<{ requests: number }>(`SELECT count() AS requests
 FROM tokenlayer.proxy_usage FINAL WHERE credential = '${hash}'
 AND ts > fromUnixTimestamp64Milli(${prior.at}) AND ts <= fromUnixTimestamp64Milli(${at})
 SETTINGS max_execution_time=5`);
          for (const window of ["weekly", "fable"] as const) {
            const delta = outsideDelta(prior[window], window === "weekly" ? weekly.utilization : fable.utilization,
              Number(rows[0]?.requests ?? NaN));
            if (delta !== null) outside.set(hash, [...(outside.get(hash) ?? []),
              { at: new Date(prior.at).toISOString(), delta, window }].slice(-20));
          }
        }
        persistOutside();
      }
      const reset = state.resets?.[c.email ?? c.id];
      const other = Object.values(state.baseline).find(b => b.email !== c.email)?.email ?? "the other account";
      const own = currentReadings(state.recovery?.[c.id], c, Date.now());
      return {
        outside: outside.get(hash) ?? [],
        outsideCoverage: coverage,
        resets: reset,
        capPolicy: spillEnabled(state, c.email ?? c.id) ? `At the cap: spills to ${other}` :
          reset?.left == null ? "count unknown: waiting; confirm your reset count to allow spill" :
          `At the cap: wait for your reset (${reset.left} left)`,
        id: c.id,
        email: c.email,
        label: label(c.email),
        status: c.status,
        cooldowns: c.cooldowns,
        next_retry_after: c.next_retry_after,
        quota_blocked: c.quota_blocked,
        weekly: orOwn(quota(own.shown.quota, "7d"), own.weekly),
        fable: orOwn(quota(own.shown.model_quotas?.[FABLE_MODEL], "7d_oi"), own.fable),
        catalog: await o.hub.catalog(c.id),
        priority: c.priority ?? null,
        order: orders[i],
        exclusionsSource: "management API exact catalog and priority",
      };
    }));
    return held ? holdIdle(list, all) : list;
  }
  async function tools() {
    // A hub failure becomes one Claude UNKNOWN row; it must not hide the vendor rows.
    const [snap, obs, use] = await Promise.all([m4(), o.hub.observations().catch(() => null),
      o.ch.queryJSON<any>(claudeUseSQL).catch(() => null)]);
    return {
      rows: toolRows({ m4: snap, claude: obs && currentAccounts(load(), obs), claudeUse: use }),
      m4: { state: snap.state, generated_at: snap.usage?.generated_at ?? null,
        fetched_at: snap.fetched_at === null ? null : new Date(snap.fetched_at).toISOString() },
    };
  }
  function storeTime(value: unknown) {
    const now = Number(value);
    if (!Number.isSafeInteger(now) || now <= 0) throw new Error("Missing store clock");
    return now;
  }
  async function macs(withHours: boolean, span: AgentSpan = "7d", requireClock = false) {
    const [current, beats, clock, hourly] = await Promise.all([
      o.ch.queryJSON<any>(agentsNowSQL), o.ch.queryJSON<any>(heartbeatSQL),
      o.ch.queryJSON<any>(clockSQL), withHours ? o.ch.queryJSON<any>(agentsSpanSQL(span)) : Promise.resolve([]),
    ]);
    const now = requireClock ? storeTime(clock[0]?.now) : Number(clock[0]?.now ?? Date.now());
    const list = agents({ now, current, beats, hourly, span });
    return { as_of: new Date(now).toISOString(), limits: LIMITS, span, kept_days: SESSION_KEEP_DAYS,
      macs: list, both: agentsBoth({ now, current, hourly, span, macs: list }) };
  }
  /** One span of Spend across every app. A failed read is an explicit section error, never an empty success. */
  async function spendRead(span: SpendAllSpan, sectionOnly = false) {
    try {
      const [meta] = await o.ch.queryJSON<SpendMeta>(spendMetaSQL);
      if (!meta) throw new Error("no clock");
      if (sectionOnly) storeTime(meta.now);
      const { from, to } = spendDays(span, meta.today, meta.first_day || null);
      const data = spendAll(await o.ch.queryJSON<SpendQueryRow>(spendRowsSQL(from, to, SPEND_BUCKET[span])), meta, span);
      if (!sectionOnly) return data;
      const { apps, families, updated_at, total, locations, periods, rows, ...page } = data;
      return { ...page, total: { tokens: total.tokens, cost: total.cost, unpriced_tokens: total.unpriced_tokens },
        locations: locations.map(({ ran_as, ran_as_source, ...location }) => location),
        periods: periods.map(({ apps, families, ...period }) => period),
        rows: rows.map(({ apps, families, messages, ...row }) => row) };
    } catch (error) {
      if (sectionOnly) throw error; // The cache can retain the last good answer.
      return { source: "apps", span, error: "Spend source unavailable" };
    }
  }
  /** `lean` (GET /api/usage): only the meters and the 24 h pace; no catalogs, history, agents or spend, and each
   * account carries its ledger key so callers join by identity, never by display label. */
  async function overview(windowHours: number, lean = false, spans: { agents: AgentSpan; spend: SpendSpan } = { agents: "7d", spend: "week" }) {
    // Unlike the legacy /api/accounts path, this read never persists outside-use samples.
    // A source failure is explicit in its section, never a fabricated successful empty aggregate.
    // Do not return dependency exception text: it can contain private paths, addresses or query details.
    const state = load();
    const observations = o.hub.observations().then(all => all.map(raw => {
      const own = currentReadings(state.recovery?.[raw.id], raw, Date.now());
      return { ...own, c: own.shown, gone: { weekly: !!raw.quota && !own.shown.quota,
        fable: !!raw.model_quotas?.[FABLE_MODEL] && !own.shown.model_quotas?.[FABLE_MODEL] } };
    }));
    const accountData = async () => {
      const obs = await observations;
      const label = labeller(obs.map(({c}) => c.email));
      return Promise.all(obs.map(async own => ({ ...own, label: label(own.c.email), models: lean ? [] : await o.hub.catalog(own.c.id) })));
    };
    // A week's read is split at each live reading's timestamp, so it waits for the readings; shorter reads send every row.
    const marks = async () => windowHours <= 24 ? [] : (await observations).map(({c}) => {
      const at = (v: unknown) => Number.isSafeInteger(toMs(v)) ? toMs(v) : null;
      return { credential: labelHash(c.auth_index), weekly: at(c.quota?.observed_at), fable: at(c.model_quotas?.[FABLE_MODEL]?.observed_at) };
    }).filter(c => c.credential);
    const pace24 = o.ch.queryJSON<any>(paceSQL(24)).catch(() => null);
    const [accountReads, rows, rows24, recorded, agentData, spent, clock] = await Promise.all([
      accountData().catch(() => null),
      windowHours === 24 ? pace24 : marks().then(m => o.ch.queryJSON<any>(paceSQL(windowHours, m)))
        .then(r => paceRowsWithin(r, windowHours)).catch(() => null), pace24,
      lean ? null : o.ch.queryJSON<any>(historySQL).catch(() => null), lean ? null : macs(true, spans.agents).catch(() => null),
      lean ? null : o.ch.queryJSON<any>(spendSpanSQL(spans.spend)).catch(() => null),
      lean ? o.ch.queryJSON<any>(clockSQL).catch(() => null) : null,
    ]);
    const clockNow = Number(clock?.[0]?.now);
    const now = agentData ? Date.parse(agentData.as_of) : Number.isFinite(clockNow) ? clockNow : Date.now();
    const seasonal = lean ? null : await liveClaude(now);
    // Freeze the observation/clock cutoffs before the aggregate so requests after each reading are counted.
    const cutoffs = accountReads?.map(({c}) => ({ credential: labelHash(c.auth_index),
      weekly: toMs(c.quota?.observed_at), fable: toMs(c.model_quotas?.[FABLE_MODEL]?.observed_at) })) ?? [];
    const eligible = cutoffs.filter(c => c.credential && [c.weekly, c.fable].some(at =>
      Number.isFinite(at) && at <= now - LIMITS.quotaStaleMin * 60_000 && at >= now - REQUEST_LOOKBACK_MS))
      .map(c => ({...c, weekly: Number.isFinite(c.weekly) ? c.weekly : now,
        fable: Number.isFinite(c.fable) ? c.fable : now}));
    const requestSQL = meterRequestsSQL(eligible, now);
    const requests = requestSQL ? await o.ch.queryJSON<{credential: string; weekly_requests: number; fable_requests: number}>(requestSQL).catch(() => null) : null;
    const proof = (credential: string, at: number, window: "weekly" | "fable") => {
      if (!eligible.some(c => c.credential === credential) || requests === null || at < now - REQUEST_LOOKBACK_MS || !Number.isFinite(at)) return null;
      const row = requests.find(r => r.credential === credential);
      return row ? Number(row[window === "weekly" ? "weekly_requests" : "fable_requests"]) : 0;
    };
    // Selector priority descending, then Auth.ID byte order (Go string comparison).
    // Identities stay server-side; the browser only gets each credential's ordinal.
    const routeRanks = selectorRanks((accountReads ?? []).map(({c}) => c));
    const current = accountReads?.map(({c, label, models, ...own}) => {
      const weekly = meter(quota(c.quota, "7d"), now, { requests: proof(labelHash(c.auth_index), toMs(c.quota?.observed_at), "weekly"), model: "Claude" }, own.weekly);
      const fable = meter(quota(c.model_quotas?.[FABLE_MODEL], "7d_oi"), now, { requests: proof(labelHash(c.auth_index), toMs(c.model_quotas?.[FABLE_MODEL]?.observed_at), "fable"), model: "Fable" }, own.fable);
      const cooldown = Math.max(0, ...(c.cooldowns ?? []).filter(x => x.scope === 'credential').map(x =>
        Math.max(Date.parse(x.retry_at ?? '') || 0, now + (x.remaining_seconds ?? 0) * 1000)));
      return { label, credential: labelHash(c.auth_index), status: c.status,
        route_rank: routeRanks.get(c.id),
        blocked: c.disabled || c.status === 'disabled' ? 'disabled'
          : authBlocked(c, now) ? 'auth' : null,
        // Credential-wide cooling can defer fill-first demand. Do not expose model ids or credential identities.
        cooldown_until: cooldown > now ? new Date(cooldown).toISOString() : null,
        ...(!lean ? { account_handle: claudeHandle(c, now), weekly_gaps: weeklyGaps(recorded, labelHash(c.auth_index), weekly, now) } : {}),
        role: state.mode === "partition" ? ((c.email ?? c.id) === state.fableAccount ? "fable" : "other")
          : "all models (by priority)",
        models, priority: c.priority ?? null, weekly, fable,
        read_at: weekly.observed_at, stale: weekly.state !== "fresh" && weekly.state !== "held" && weekly.state !== "inferred-full",
        ...(lean ? { key: c.email ?? c.id } : {}) };
    }) ?? null;
    const labels = new Map((current ?? []).map(c => [c.credential, c.label]));
    return { as_of: new Date(now).toISOString(), pace_span: lookbackKey(windowHours), window: windowHours === 3 ? PACE_WINDOW
        : paceWindowWords(windowHours), limits: LIMITS,
      routing: { mode: state.mode, spill: state.nonFableSpill, applied: state.applied },
      accounts: current ?? { error: "Account source unavailable" },
      burn: current === null || rows === null ? { error: "Burn source unavailable" } : current.map(c => ({ label: c.label, credential: c.credential,
        ...Object.fromEntries((["weekly", "fable"] as const).map(window => {
          const m = c[window];
          const p = pace(samplesFrom(rows, c.credential, window), m, now, windowHours);
          const view = outlook(m, p, now);
          // The tooltip's second pace. A failed 24 h read leaves it null and the chosen window intact.
          const p24 = rows24 === null ? null : pace(samplesFrom(rows24, c.credential, window), m, now, 24);
          const view24 = p24 && outlook(m, p24, now);
          return [window, { ...p, outlook: view,
            run_out: view.kind === "lasts" ? "not before reset" : p.empty_at,
            next_reset: resetGain(m, p, now),
            pace_24h: p24 && { window: p24.window, per_hour: p24.per_hour, empty_at: p24.empty_at, words: p24.words,
              run_out: view24!.kind === "lasts" ? "not before reset" : p24.empty_at,
              next_reset: resetGain(m, p24, now) } }];
        })) })),
      ...(lean || current === null ? {} : { prediction: dashboardPrediction(current.map(c => ({
        id: c.credential,
        rank: c.route_rank,
        enabled: c.blocked === null,
        cool: toMs(c.cooldown_until) || null,
        used: c.weekly.pct,
        reset: toMs(c.weekly.reset_at) || null,
        observed: toMs(c.weekly.observed_at),
        measured: c.weekly.basis === "measured",
        rows: samplesFrom(rows24 ?? [], c.credential, "weekly").map(r => ({
          ...r, pct: Math.round(r.pct * 10) / 10, reset: r.reset || null,
        })),
      })), state, now, rows24 !== null) }),
      // The default prediction: each account meter's own hour-of-week line and its own measured error (additive field).
      ...(lean ? {} : { forecast: current === null || seasonal === null ? { error: "Forecast history unavailable" } : (() => {
        const scores = forecastScores();
        return { method: "hour-of-week", accounts: current.map(c => ({ credential: c.credential,
          ...Object.fromEntries((["weekly", "fable"] as const).map(window => {
            const live = c[window], at = toMs(live.observed_at);
            // No line starts from a reading that a clear superseded. With none since, all the history is from before the clear.
            const gone = live.state === "none" && accountReads!.some(a => labelHash(a.c.auth_index) === c.credential && a.gone[window]);
            const rows = gone ? [] : (seasonal.get(`${c.credential}/${window}`) ?? []).filter(r => live.source !== "usage" || live.reset_at !== null || r.at < at);
            if (live.source === "usage" && live.basis === "measured" && live.pct !== null && at <= now && at > (rows.at(-1)?.at ?? -Infinity))
              rows.push({at, available:at, pct:live.pct, reset:Number.isFinite(toMs(live.reset_at)) ? toMs(live.reset_at) : null});
            const inferred = live.state === "inferred-full" ? {at:toMs(live.inferred_from),reset:toMs(live.reset_at)} : undefined;
            const opts = { claude: true, freshMinutes: FRESH_MINUTES, horizonHours: 240, inferred };
            return [window, { ...seasonalPath(rows, now, opts),
              // The rough line beside it. Held means the hub proved no request since the reading this history ends on.
              // Bounded by, and only valid in, the reset cycle the hub reports for this same account and meter now.
              rough: roughPath(rows, now, { ...opts, held: heldAt(c[window], rows), current: { reset: Number.isFinite(toMs(c[window].reset_at)) ? toMs(c[window].reset_at) : null } }),
              measured: measuredFor(scores, `claude/${window}/${c.credential}`) }];
          })) })) };
      })() }),
      history: recorded === null ? { error: "History source unavailable" }
        : quotaHistory(recorded).map(r => ({ ...r, label: labels.get(r.credential) ?? "Unknown account" })),
      agents: agentData ?? { error: "Agent source unavailable" },
      spend: spent === null ? { error: "Spend source unavailable" } : spend(spent, now, spans.spend) };
  }
  async function burn() {
    const rawRows = await o.ch.queryJSON<{
      credential: string;
      window: string;
      ts: string;
      utilization: number | null;
    }>(burnSQL);
    const rows = await joinAccounts(rawRows);
    const current = await accounts();
    const groups = new Map<string, typeof rows>();
    for (const r of rows) {
      const key = r.account + ":" + r.window;
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    return {
      estimate: true,
      method: "first-to-last delta",
      rows,
      projections: [...groups].map(function callback12([key, rs]) {
        const valid = rs.filter(function callback10(r) {
            return r.utilization !== null;
          }),
          a = valid[0],
          b = valid.at(-1);
        const hours = a && b ? (parseTime(b.ts) - parseTime(a.ts)) / 3600000 : 0;
        const rate = hours > 0 ? (b!.utilization! - a!.utilization!) / hours : 0;
        const cap =
          rate > 0 ? Date.now() + (Math.max(0, 1 - b!.utilization!) / rate) * 3600000 : null;
        const reset = parseTime(
          current.find(function callback11(c) {
            return c.email === a?.account;
          })?.weekly.reset,
        );
        return {
          key,
          perHour: rate > 0 ? rate : null,
          projectedCapAt:
            cap && Number.isFinite(reset) && cap < reset ? new Date(cap).toISOString() : null,
        };
      }),
    };
  }
}
export function dashboardServer(client: ClickHouse, env: Record<string, string | undefined>,
  options: Omit<Parameters<typeof createHandler>[0], "ch" | "hub">) {
  const ch = new ReadQueue(client);
  return { ch, fetch: createHandler({ ...options, ch, hub: routingHub(env, ch) }) };
}

export function start(page?: (token: string, view: View, copies: string) => string) {
  const env = loadEnvFiles(["~/.config/tokenlayer/hub.env", "~/.config/tokenlayer/clickhouse.env"]);
  if (!env.TOKENLAYER_DASHBOARD_LOGINS?.trim() || !env.TOKENLAYER_DASHBOARD_ORIGIN) {
    writeErr("Dashboard requires allowlist and origin; local processes can forge identity headers");
    throw Error("Dashboard identity configuration required");
  }
  const config = join(homedir(), ".config/tokenlayer");
  const local = localVendorSource();
  let current: Awaited<ReturnType<typeof readVendorSnapshot>> | undefined;
  const { ch, fetch } = dashboardServer(ClickHouse.fromEnv(env), env, {
      warmLimits: true,
      warmAgents: true,
      logins: (env.TOKENLAYER_DASHBOARD_LOGINS ?? "")
        .split(",")
        .map(function callback13(x) {
          return x.trim();
        })
        .filter(Boolean),
      origin:
        env.TOKENLAYER_DASHBOARD_ORIGIN ?? "https://locals-macbook-pro.tail5ef6be.ts.net:8448",
      secret: crypto.randomUUID(),
      identityKey: accountKey(config),
      vendorSnapshot: async () => current ?? readVendorSnapshot(),
      collectVendors: () => stopCollection.fresh(),
      apiCredits: creditsSource(),
      fableAccount: env.TOKENLAYER_FABLE_ACCOUNT,
      page,
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    maxRequestBodySize: 8192,
    port: Number(env.TOKENLAYER_DASHBOARD_PORT ?? 8448),
    fetch,
  });
  const stopCollection = startVendorCollection(ch, readVendorSnapshot, writeErr, readAgyFile, {
    local:local.read, match:local.match, inbox:() => readVendorInbox(config),
    publish:snapshot => {current = snapshot;},
  });
  const stop = server.stop.bind(server);
  server.stop = ((...args: Parameters<typeof stop>) => { stopCollection(); return stop(...args); }) as typeof server.stop;
  return server;
}
if (import.meta.main) start();
export function parseTime(value: unknown): number {
  if (value === null || value === undefined) return NaN;
  const text = String(value);
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text) * 1000;
  return Date.parse(/(Z|[+-]\d\d:\d\d)$/.test(text) ? text : text.replace(" ", "T") + "Z");
}
export function recommend(c: any, now = Date.now()) {
  const f = c.fable.utilization === null ? null : c.fable.utilization * 0.5;
  const refill = meterCapped(c.fable) && !(parseTime(c.fable.reset) <= now);
  const hours = (parseTime(c.weekly.reset) - now) / 3600000;
  const capped = cappedUntil(c.weekly, now);
  // A capped account serves no traffic, so its reading goes stale; the cap still holds until its reset.
  const ended = meterCapped(c.weekly) && hours <= 0;
  const rescue = !ended && meterCapped(c.weekly);
  const timing = Number.isFinite(hours)
    ? `${Math.max(0, Math.round(hours))} h to natural reset. ` +
      (hours < 36
        ? "Under 36 h: wait unless urgent or resets expiring."
        : "36 h heuristic: confirm urgency and alternate capacity.")
    : "Natural reset time could not be parsed; 36 h heuristic unavailable.";
  const rule = refill ? "(a) Fable-cap refill" : rescue ? "(b) Weekly-cap rescue" : null;
  const nothing = f === 0;
  const refund =
    f === null
      ? "refund unknown, check Settings > Usage"
      : nothing ? "a reset refunds nothing now (Fable unused)"
      : `maximum refund ${Math.round(f * 100)}% of week`;
  const stale = ended || (refill ? c.fable.stale : rescue ? c.weekly.stale && capped === null
    : c.weekly.stale || c.fable.stale);
  return {
    account: c.email,
    verdict: stale ? "UNKNOWN" : rule && !nothing ? "consider" : "wait",
    reason: (
      (rescue ? "weekly cap reached (resets " + clock(c.weekly.reset) + "). " : "") +
      (ended ? "The weekly cap was reached, but its reset has passed; recheck Usage. " : "") +
      (rule
        ? rule +
          ": " +
          refund +
          (rescue && f !== null && !nothing && f <= 0.1 ? "; small refund: only for urgent work." : ".")
        : ended ? "" : "No cap trigger observed; urgent work may justify an override.") +
      (ended ? "" : " " + timing) +
      (stale && !ended ? " Observations stale; verify Usage." : "")).trim(),
    worthPctOfWeek: f === null ? null : Math.round(f * 100),
    hoursToReset: Number.isFinite(hours) ? hours : null,
  };
}
function clock(reset: unknown) {
  const at = parseTime(reset);
  return !Number.isFinite(at) ? "time unknown" : israelClock(new Date(at));
}

export function resolveSession(id: string) {
  if (!/^[a-zA-Z0-9-]{1,100}$/.test(id)) return null;
  const root = join(homedir(), ".claude/projects");
  try {
    for (const dir of readdirSync(root).slice(0, 1000)) {
      const file = join(root, dir, id + ".jsonl");
      if (existsSync(file)) return file;
    }
  } catch {}
  return null;
}

/** A meter's "held" proof applies to its recorded history only when that history ends on the reading it was proven from. */
export function heldAt(m: { state: string; observed_at: string | null; pct: number | null; reset_at?: string | null }, rows: Reading[]) {
  const last = rows.at(-1), observed = toMs(m.observed_at), reset = toMs(m.reset_at);
  // Same reading (time and value) AND the same reset: a proof about another reset cycle authorizes nothing here.
  // Reset headers are whole seconds and can differ by a second between requests; anything further is another reset.
  return m.state === "held" && !!last && m.pct !== null && Math.abs(last.at - observed) <= 60_000 && Math.abs(last.pct - m.pct) < 0.1 &&
    Number.isFinite(reset) && last.reset !== null && Math.abs(last.reset - reset) <= RESET_TOLERANCE_MS;
}
