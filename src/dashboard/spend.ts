// Spend by project across every app (Claude Code, T3 Code, Codex, Antigravity, ...), over any span back to the first
// recorded day, with the cost those tokens would have at API list prices. Reads tokenlayer.usage_daily (durable daily
// totals per day x machine x harness x client x project x model, schema/015) with FINAL: a `--replace` backfill hides
// old rows behind newer all-zero rows, and a plain sum() would still count the old ones until ClickHouse merges.
// Pure derivations and SQL only; server.ts does the I/O.
import { costOf, priceFor, PRICE_SOURCES } from "./prices";
import { displayProject, foldWorktree } from "../usage-daily/project";

/** Spans: the Israel week so far (the default), the week before, the last 30 or 90 Israel days, or every recorded day. */
export const SPEND_ALL_SPANS = ["week", "lastweek", "30d", "90d", "all"] as const;
export type SpendAllSpan = typeof SPEND_ALL_SPANS[number];
/** The bar each span's time strip uses. */
export const SPEND_BUCKET: Record<SpendAllSpan, "day" | "week" | "month"> =
  { week: "day", lastweek: "day", "30d": "week", "90d": "week", all: "month" };

/** Legacy API client totals, keyed by usage_daily.client (src/usage-daily/types.ts resolveClient). */
export const APPS = [
  { key: "claude-code", name: "Claude Code" },
  { key: "claude-code-scripted", name: "Claude Code scripted" },
  { key: "claude-cloud", name: "Claude cloud" },
  { key: "t3-code", name: "T3 Code" },
  { key: "agent-sdk", name: "Claude Agent SDK app" },
  { key: "t3-stamped", name: "T3 Code, stamped" },
  { key: "codex-cli", name: "Codex CLI" },
  { key: "codex-scripted", name: "Codex scripted" },
  { key: "codex-desktop", name: "Codex Desktop" },
  { key: "agy", name: "Antigravity" },
  { key: "kiro", name: "Kiro" },
  { key: "other", name: "Other apps" },
] as const;
export type AppKey = typeof APPS[number]["key"];
const APP_KEYS = new Set<string>(APPS.map(a => a.key));
export const appOf = (client: string): AppKey => (APP_KEYS.has(client) ? client : "other") as AppKey;

/** Model families, in bar order. The Claude rule is modelFamily's in model-families.js; GPT covers OpenAI's models
 * (gpt-*, codex-*, o-series); a row with no model id, or any other model, is Unknown (Routing's word for it). */
export const FAMILIES = [
  { key: "gpt", name: "GPT" }, { key: "opus", name: "Opus" }, { key: "sonnet", name: "Sonnet" },
  { key: "haiku", name: "Haiku" }, { key: "other", name: "Unknown models" }, { key: "fable", name: "Fable" },
] as const;
export type FamilyKey = typeof FAMILIES[number]["key"];
const FAMILY_RANK = Object.fromEntries(FAMILIES.map((f, i) => [f.key, i])) as Record<FamilyKey, number>;
export function familyOf(model: string): FamilyKey {
  const m = /^claude-(?:\d[\d.-]*-)?(fable|opus|sonnet|haiku)(?:-|$)/i.exec(model);
  if (m) return m[1]!.toLowerCase() as FamilyKey;
  return /^(?:gpt-|codex-|o\d(?:-|$))/i.test(model) ? "gpt" : "other";
}

const AGENTS = [
  { key: "claude", name: "Claude" }, { key: "codex", name: "Codex" },
  { key: "antigravity", name: "Antigravity" }, { key: "other", name: "Other" },
] as const;
/** Where it ran, as two separate facts, each from its own evidence; null means not recorded.
 * - `launched_by`: the app that started the run, only when that app's own stamp survives in the daily row: T3 Code
 *   (`t3-stamped`, Codex originator `T3 Code`, native T3 Antigravity path), Codex Desktop, Claude cloud.
 * - `ran_as`: the mode the agent's own entrypoint/originator marker reports (`ran_as_source: "agent marker"`):
 *   `interactive` (cli, codex-tui) or `headless` (sdk-cli, sdk-ts, codex_exec, codex_sdk_ts). A launcher's stamp says
 *   nothing about the mode, and a launcher can override the marker, so the field says whose word it is.
 * Terminal and Headless have no launcher: a shell, cmuxlayer pane or script leaves no mark, so a cmuxlayer-launched
 * `claude -p` is Headless with its launcher not recorded until a launch record names it. `t3-or-sdk` holds older Claude
 * rows written as `t3-code` before stamped T3 runs and sdk-ts runs were told apart: either could be inside. */
const LOCATIONS = [
  { key: "terminal", name: "Terminal", launched_by: null, ran_as: "interactive", ran_as_source: "agent marker" },
  { key: "t3", name: "In T3", launched_by: "T3 Code", ran_as: null, ran_as_source: null },
  { key: "t3-or-sdk", name: "T3 or Agent SDK", launched_by: null, ran_as: null, ran_as_source: null },
  { key: "desktop", name: "Desktop app", launched_by: "Codex Desktop", ran_as: null, ran_as_source: null },
  { key: "headless", name: "Headless", launched_by: null, ran_as: "headless", ran_as_source: "agent marker" },
  { key: "cloud", name: "Cloud", launched_by: "Claude cloud", ran_as: null, ran_as_source: null },
  { key: "unknown", name: "Unknown", launched_by: null, ran_as: null, ran_as_source: null },
] as const satisfies readonly { key: string; name: string; launched_by: string | null; ran_as: string | null;
  ran_as_source: string | null }[];
type AgentKey = typeof AGENTS[number]["key"];
type LocationKey = typeof LOCATIONS[number]["key"];
/** Whose each client is, said here only: the token totals and each agent's first recorded day (AGENT_RULE) both read it. */
export const CLIENT_GROUPS = {
  "claude-code": ["claude", "terminal"],
  "claude-code-scripted": ["claude", "headless"],
  // Entrypoint sdk-ts: Claude ran through the Agent SDK and no app named itself, so it is not counted as T3.
  "agent-sdk": ["claude", "headless"],
  // Entrypoint t3-code: T3's own stamp survives in this client.
  "t3-stamped": ["claude", "t3"],
  "claude-cloud": ["claude", "cloud"],
  "codex-cli": ["codex", "terminal"],
  "codex-scripted": ["codex", "headless"],
  "codex-desktop": ["codex", "desktop"],
  agy: ["antigravity", "unknown"],
  kiro: ["other", "unknown"],
  other: ["other", "unknown"],
} as const satisfies Record<Exclude<AppKey, "t3-code">, readonly [AgentKey, LocationKey]>;

/** A legacy `t3-code` row proves T3 only through its agent's own evidence: a Codex originator `T3 Code`, a native T3
 * Antigravity path, or a Kiro row. A Claude or agent-less one may be a collapsed sdk-ts run (#307 R1-2). */
function t3Location(harness: string): LocationKey {
  return harness === "codex" || harness === "antigravity" || harness === "kiro" ? "t3" : "t3-or-sdk";
}
function t3Agent(harness: string, family: FamilyKey): AgentKey {
  if (harness === "claude" || harness === "codex" || harness === "antigravity") return harness;
  // Some historical rows retain only the generic T3 harness. Kiro records credits, and the captured
  // Antigravity transcripts have no model id. An unrecognized or missing model cannot establish the agent.
  if (harness !== "t3" || family === "other") return "other";
  return family === "gpt" ? "codex" : "claude";
}

// ---------- span → Israel days ----------
const DAY = 86_400_000;
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);
const dayStr = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (day: string, n: number) => dayStr(dayMs(day) + n * DAY);
const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && dayStr(dayMs(v)) === v;
/** Monday of the ISO week holding `day` (calendar arithmetic: no clock or time zone is involved). */
export const mondayOf = (day: string) => addDays(day, -((new Date(dayMs(day)).getUTCDay() + 6) % 7));

/** The inclusive Israel-day range a span covers, given today's Israel date and the first recorded day (null: none yet). */
export function spendDays(span: SpendAllSpan, today: string, firstDay: string | null): { from: string; to: string } {
  const monday = mondayOf(today);
  switch (span) {
    case "week": return { from: monday, to: today };
    case "lastweek": return { from: addDays(monday, -7), to: addDays(monday, -1) };
    case "30d": return { from: addDays(today, -29), to: today };
    case "90d": return { from: addDays(today, -89), to: today };
    case "all": return { from: firstDay && firstDay <= today ? firstDay : today, to: today };
  }
}
/** The start of the bar holding `day`. */
export function bucketOf(day: string, bucket: "day" | "week" | "month") {
  return bucket === "day" ? day : bucket === "week" ? mondayOf(day) : day.slice(0, 8) + "01";
}
/** The last day of the bar starting `start`. */
export function bucketEnd(start: string, bucket: "day" | "week" | "month") {
  if (bucket === "day") return start;
  if (bucket === "week") return addDays(start, 6);
  const d = new Date(dayMs(start)); d.setUTCMonth(d.getUTCMonth() + 1); return addDays(dayStr(d.getTime()), -1);
}
/** Every bar from `from` through `to`, oldest first. */
export function bucketStarts(from: string, to: string, bucket: "day" | "week" | "month"): string[] {
  const out: string[] = [];
  for (let at = bucketOf(from, bucket); at <= to;) {
    out.push(at);
    if (bucket === "day") at = addDays(at, 1);
    else if (bucket === "week") at = addDays(at, 7);
    else { const d = new Date(dayMs(at)); d.setUTCMonth(d.getUTCMonth() + 1); at = dayStr(d.getTime()); }
  }
  return out;
}

// ---------- SQL ----------
// Where each agent's own records start: the first Israel day with its tokens, by the same client/harness/model rule the
// view uses (CLIENT_GROUPS and t3Agent). A later start than the history's says that agent was not recorded before it;
// it never says the agent was unused.
const TOKENS = "(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens) > 0";
const agentRule = (agent: AgentKey, legacyT3: string) => `client IN (${Object.entries(CLIENT_GROUPS)
  .filter(([, [owner]]) => owner === agent).map(([client]) => `'${client}'`).join(", ")}) OR (client = 't3-code' AND (${legacyT3}))`;
const AGENT_RULE = {
  claude: agentRule("claude", "harness = 'claude' OR (harness = 't3' AND match(model, '(?i)^claude-'))"),
  codex: agentRule("codex", "harness = 'codex' OR (harness = 't3' AND match(model, '(?i)^(gpt-|codex-|o[0-9])'))"),
  antigravity: agentRule("antigravity", "harness = 'antigravity'"),
} satisfies Record<Exclude<AgentKey, "other">, string>;
// One scan for all three, as "claude|codex|antigravity" ('' where an agent has no tokens yet).
const AGENT_FIRST_SQL = `(SELECT concat(${Object.values(AGENT_RULE).map(rule =>
  `if(countIf(${TOKENS} AND (${rule})) = 0, '', toString(minIf(day, ${TOKENS} AND (${rule}))))`).join(", '|', ")})
 FROM tokenlayer.usage_daily FINAL) AS agent_first`;
export const COVERED_AGENTS = Object.keys(AGENT_RULE) as (keyof typeof AGENT_RULE)[];
/** ClickHouse's clock as an Israel date, where the history begins, and its newest change. */
export const spendMetaSQL = `SELECT toString(toDate(now64(3), 'Asia/Jerusalem')) AS today, toUnixTimestamp64Milli(now64(3)) AS now,
 (SELECT if(count() = 0, '', toString(min(day))) FROM tokenlayer.usage_daily FINAL WHERE messages > 0 OR sessions > 0) AS first_day,
 (SELECT toUnixTimestamp64Milli(max(updated_at)) FROM tokenlayer.usage_daily) AS updated,
 ${AGENT_FIRST_SQL}
 SETTINGS max_execution_time=5`;
const BUCKET_SQL = { day: "day", week: "toMonday(day)", month: "toStartOfMonth(day)" } as const;
/** Token sums per bar x project x client x harness x model over [from, to] (Israel days). Tombstones drop out. */
export function spendRowsSQL(from: string, to: string, bucket: "day" | "week" | "month") {
  if (!isDay(from) || !isDay(to)) throw new Error("spend: invalid day range");
  return `SELECT toString(${BUCKET_SQL[bucket]}) AS period, project, client, harness, model,
 sum(input_tokens) AS input, sum(output_tokens) AS output, sum(cache_read_tokens) AS cache_read,
 sum(cache_creation_tokens) AS cache_write, sum(reasoning_tokens) AS reasoning, sum(messages) AS messages
 FROM tokenlayer.usage_daily FINAL
 WHERE day >= toDate('${from}') AND day <= toDate('${to}')
 GROUP BY period, project, client, harness, model
 HAVING input + output + cache_read + cache_write > 0
 SETTINGS max_execution_time=5`;
}

// ---------- shaping ----------
export type SpendQueryRow = { period: string; project: string; client: string; harness: string; model: string; input: unknown; output: unknown;
  cache_read: unknown; cache_write: unknown; reasoning: unknown; messages: unknown };
export type SpendMeta = { today: string; now: unknown; first_day: string; updated: unknown; agent_first?: unknown };
/** Days or bars other than a span's own: the Spend page has any week, and 30 days by day (src/spend/answer.ts). */
export type SpendView = { from: string; to: string; bucket: "day" | "week" | "month" };
type Split<K extends string> = Partial<Record<K, number>>;
type Money = { tokens: number; cost: number; unpriced_tokens: number };
/** `models` is keyed by the exact model id as recorded ("" when the row has none). */
type SpendSplits = { apps: Split<AppKey>; families: Split<FamilyKey>; agents: Split<AgentKey>; locations: Split<LocationKey>;
  models: Split<string> };
export type SpendProject = Money & SpendSplits & { project: string; messages: number };

/** A history older than this with no change says the 15-minute rollup may have stopped. Quiet hours change nothing, so
 * the line stays calm until then. */
export const HISTORY_STALE_HOURS = 6;
const NO_MODEL = "(no model recorded)";
/** The By model view's name for a row with no model id: kept apart from ids the page has no family for. */
export const NO_MODEL_NAME = "No model recorded";

const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const add = <K extends string>(split: Split<K>, key: K, n: number) => { split[key] = (split[key] ?? 0) + n; };
const money = (): Money => ({ tokens: 0, cost: 0, unpriced_tokens: 0 });
// Model ids are arbitrary strings (an id could be "constructor" or "__proto__"), so their split has no prototype: every
// id is an own key with its own count, and JSON carries each one as written.
const splits = (): SpendSplits => ({ apps: {}, families: {}, agents: {}, locations: {}, models: Object.create(null) as Split<string> });
function groupMoney<K extends string>(groups: Map<K, Money>, key: K): Money {
  const existing = groups.get(key);
  if (existing) return existing;
  const entry = money();
  groups.set(key, entry);
  return entry;
}
const tokensOf = (r: SpendQueryRow) => ({ input: num(r.input), output: num(r.output), cacheRead: num(r.cache_read), cacheWrite: num(r.cache_write) });
/** The agent and the place a row counts for. */
function whose(r: SpendQueryRow): readonly [AgentKey, LocationKey] {
  const app = appOf(r.client);
  return app === "t3-code" ? [t3Agent(r.harness, familyOf(r.model)), t3Location(r.harness)] : CLIENT_GROUPS[app];
}
/** The project a row counts for. Rows written before the rollup folded worktree folders still say `cmuxlayer.wt`; they
 * count as their repo here. */
const projectOf = (r: SpendQueryRow) => r.project ? displayProject(foldWorktree(r.project)) : "(no folder recorded)";
/** The first bar with tokens of each agent. */
function countedFrom(rows: SpendQueryRow[]) {
  const first = new Map<AgentKey, string>();
  for (const r of rows) {
    const [agent] = whose(r), start = String(r.period).slice(0, 10), t = tokensOf(r);
    if (t.input + t.output + t.cacheRead + t.cacheWrite > 0 && start < (first.get(agent) ?? "~")) first.set(agent, start);
  }
  return first;
}
/** Dollars rounded to the cent, so sums of rows never show float dust. */
const cents = (n: number) => Math.round(n * 100) / 100;

/**
 * The page's view of one span. Tokens are input + output + cache read + cache write: reasoning is already inside output
 * (both vendors), so it is reported on its own but never added again. Cost counts only priced tokens; `unpriced_tokens`
 * says how many have no list price, and groups with only unpriced tokens have cost null.
 */
export function spendAll(rows: SpendQueryRow[], meta: SpendMeta, span: SpendAllSpan, view?: SpendView) {
  const today = isDay(meta.today) ? meta.today : dayStr(Date.now());
  const firstDay = isDay(meta.first_day) ? meta.first_day : null;
  const { from, to, bucket } = view ?? { ...spendDays(span, today, firstDay), bucket: SPEND_BUCKET[span] };
  const total = { ...money(), messages: 0, reasoning: 0 };
  const apps = new Map<AppKey, Money>(), families = new Map<FamilyKey, Money>();
  const agents = new Map<AgentKey, Money>(), locations = new Map<LocationKey, Money>(), models = new Map<string, Money>();
  let unattributed_t3_tokens = 0;
  const projects = new Map<string, SpendProject>(), unpriced = new Map<string, number>();
  // This week's strip runs to Sunday (the days still to come stay empty), so its bars keep one width all week.
  const stripTo = span === "week" ? addDays(from, 6) : to;
  // A bar the span only partly covers says so: `in_progress` holds today (its numbers are "so far"), and `clipped` starts
  // before the span or the records do (the 90-day edge, or the first recorded day), with `from` the first day it counts.
  // Coverage is the records' own start (`first_day`), never where the first tokens fall: a bar wholly before it is
  // `before_records` (nothing could be recorded, which is not zero use), and this week's days to come are `future`.
  const counted = firstDay && firstDay > from ? firstDay : from;
  // An agent whose own records start after the history's: bars from before that day lack it, which is not zero use.
  // The day comes from another question than the counts: a bar that ends before it and holds the agent's tokens is right.
  const agentFirst = String(meta.agent_first ?? "").split("|"), held = countedFrom(rows);
  const coverage = COVERED_AGENTS.map((key, i) => {
    const first = agentFirst[i] ?? "", own = held.get(key), early = own !== undefined && bucketEnd(own, bucket) < first;
    return { key, name: AGENTS.find(a => a.key === key)!.name, first_day: early ? own : first };
  })
    .filter(c => isDay(c.first_day) && firstDay !== null && c.first_day > firstDay && c.first_day > from)
    .map(c => ({ key: c.key, name: c.name, first_day: c.first_day }));
  const periods = new Map(bucketStarts(from, stripTo, bucket).map(start => {
    const end = bucketEnd(start, bucket), before_records = firstDay !== null && end < firstDay;
    const clipped = !before_records && start < counted;
    return [start, { start, end, from: clipped ? counted : start, in_progress: start <= today && today <= end, clipped,
      before_records, future: start > today, tokens: 0,
      uncovered: before_records || start > today ? [] : coverage.filter(c => c.first_day > (clipped ? counted : start)).map(c => c.key),
      ...splits() }];
  }));
  for (const r of rows) {
    const t = tokensOf(r), tokens = t.input + t.output + t.cacheRead + t.cacheWrite;
    if (tokens <= 0) continue;
    const price = priceFor(r.model);
    const cost = price ? costOf(t, price) : 0, missing = price ? 0 : tokens;
    const app = appOf(r.client), family = familyOf(r.model), [agent, location] = whose(r);
    if (app === "t3-code" && agent === "other" && r.harness !== "kiro") unattributed_t3_tokens += tokens;
    const name = projectOf(r);
    const p = projects.get(name) ?? { project: name, ...money(), messages: 0, ...splits() };
    projects.set(name, p);
    for (const m of [total, p, groupMoney(apps, app), groupMoney(families, family),
      groupMoney(agents, agent), groupMoney(locations, location), groupMoney(models, r.model)]) {
      m.tokens += tokens; m.cost += cost; m.unpriced_tokens += missing;
    }
    total.messages += num(r.messages); total.reasoning += num(r.reasoning); p.messages += num(r.messages);
    if (missing) unpriced.set(r.model || NO_MODEL, (unpriced.get(r.model || NO_MODEL) ?? 0) + missing);
    const bar = periods.get(bucketOf(String(r.period).slice(0, 10), bucket));
    if (bar) bar.tokens += tokens;
    for (const split of bar ? [p, bar] : [p]) {
      add(split.apps, app, tokens); add(split.families, family, tokens);
      add(split.agents, agent, tokens); add(split.locations, location, tokens); add(split.models, r.model, tokens);
    }
  }
  const out = <T extends Money>(m: T) => ({ ...m, cost: m.tokens > m.unpriced_tokens ? cents(m.cost) : null });
  const updated = num(meta.updated) || null, now = num(meta.now) || Date.now();
  const ageH = updated === null ? null : (now - updated) / 3_600_000;
  const stale = ageH === null || ageH > HISTORY_STALE_HOURS;
  return {
    source: "apps" as const, span, from, to, bucket, first_day: firstDay,
    as_of: new Date(now).toISOString(), updated_at: updated === null ? null : new Date(updated).toISOString(),
    stale,
    words: updated === null ? "No daily history recorded yet"
      : stale ? `No change to the daily history for ${Math.floor(ageH!)} h: the 15-minute rollup may have stopped`
        : "Updated every 15 min",
    total: out(total),
    agents: AGENTS.map(a => ({ ...a, ...out(agents.get(a.key) ?? money()) })),
    locations: LOCATIONS.filter(l => locations.has(l.key)).map(l => ({ ...l, ...out(locations.get(l.key)!) })),
    unattributed_t3_tokens,
    apps: APPS.filter(a => apps.has(a.key)).map(a => ({ key: a.key, name: a.name, ...out(apps.get(a.key)!) })),
    families: FAMILIES.filter(f => families.has(f.key)).map(f => ({ key: f.key, name: f.name, ...out(families.get(f.key)!) })),
    // Exact model ids, grouped by family in bar order and biggest first inside each; a row with no id comes last.
    models: [...models].map(([key, m]) => ({ key, name: key || NO_MODEL_NAME, family: key ? familyOf(key) : "none" as const, ...out(m) }))
      .sort((x, y) => (x.key ? 0 : 1) - (y.key ? 0 : 1) || FAMILY_RANK[x.family as FamilyKey] - FAMILY_RANK[y.family as FamilyKey]
        || y.tokens - x.tokens || x.key.localeCompare(y.key)),
    coverage,
    periods: [...periods.values()],
    rows: [...projects.values()].sort((x, y) => y.tokens - x.tokens || x.project.localeCompare(y.project)).map(out),
    unpriced: [...unpriced].map(([model, tokens]) => ({ model, tokens })).sort((x, y) => y.tokens - x.tokens),
    prices: PRICE_SOURCES,
  };
}
export type SpendAll = ReturnType<typeof spendAll>;

/** What one agent used in one place with one model for a project: [which bar, tokens], for each bar that has any. */
export type SpendPart = { agent: AgentKey; location: LocationKey; model: string; bars: [bar: number, tokens: number][] };
/** Each project's tokens in their smallest parts, so the page can draw one project alone without asking again. They are
 * counted by spendAll's rules over the same rows, so they add up to that project's row whichever way they are split.
 * `costs` has the price of each of its models, null for one without a price. `starts`: the bars of spendAll, oldest first. */
export function spendParts(rows: SpendQueryRow[], starts: string[], bucket: SpendView["bucket"]) {
  type Part = Omit<SpendPart, "bars"> & { at: Map<number, number> };
  const bars = new Map(starts.map((start, i) => [start, i]));
  const projects = new Map<string, { costs: Map<string, number | null>; parts: Map<string, Part> }>();
  for (const r of rows) {
    const t = tokensOf(r), tokens = t.input + t.output + t.cacheRead + t.cacheWrite, bar = bars.get(bucketOf(String(r.period).slice(0, 10), bucket));
    if (tokens <= 0 || bar === undefined) continue;
    const name = projectOf(r), [agent, location] = whose(r), key = `${agent} ${location} ${r.model}`, price = priceFor(r.model);
    const p = projects.get(name) ?? { costs: new Map(), parts: new Map() };
    const part: Part = p.parts.get(key) ?? { agent, location, model: r.model, at: new Map() };
    projects.set(name, p);
    p.parts.set(key, part);
    part.at.set(bar, (part.at.get(bar) ?? 0) + tokens);
    p.costs.set(r.model, price ? (p.costs.get(r.model) ?? 0) + costOf(t, price) : null);
  }
  // By name: the store gives its rows in no fixed order.
  const inOrder = <T>(m: Map<string, T>) => [...m].sort(([x], [y]) => x < y ? -1 : 1);
  return new Map([...projects].map(([name, { costs, parts }]) => [name, {
    costs: inOrder(costs).map(([model, cost]): [string, number | null] => [model, cost === null ? null : cents(cost)]),
    parts: inOrder(parts).map(([, { at, ...part }]): SpendPart => ({ ...part, bars: [...at].sort((x, y) => x[0] - y[0]) })),
  }]));
}
