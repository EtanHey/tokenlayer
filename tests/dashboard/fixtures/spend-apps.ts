// A made-up daily history for Spend across every app, relative to today (the fixed-date audit): ~200 days where the
// older days run Claude Code and Codex CLI and the last 60 move to T3 Code. Public repo names only; no real numbers.
// `spendApps` returns a fake ClickHouse for the two spend queries: it reads the day range and bar from the SQL it is given.
import { addDays, bucketOf } from "../../../src/dashboard/spend";

const PROJECTS: readonly (readonly [string, number])[] = [
  ["brainlayer", 9], ["tokenlayer", 7], ["golems", 6], ["voicelayer", 5], ["orchestrator", 4], ["skill-creator", 3],
  ["cmuxlayer", 2], ["etanheyman.com", 1], ["(other)", 0.6], ["", 0.2],
  ...Array.from({ length: 28 }, (_, i): [string, number] => [`sandbox-${String(i + 1).padStart(2, "0")}`, 0.05 + i * 0.004]),
];
const M = 1e6;
/** One day's rows for a project of weight w, on day number n back from today (0 = today). */
function day(w: number, n: number) {
  const t3era = n < 60, k = w * (1 + ((n * 7) % 5) / 10);
  const row = (client: string, model: string, input: number, output: number, cacheRead: number, cacheWrite: number) =>
    ({ client, model, input: Math.round(input * k * M), output: Math.round(output * k * M), cache_read: Math.round(cacheRead * k * M),
      cache_write: Math.round(cacheWrite * k * M), reasoning: Math.round(output * k * M / 5), messages: Math.round(40 * k) });
  return t3era
    ? [row("t3-code", "claude-opus-5-5", 0.02, 1.5, 70, 2), row("t3-code", "gpt-6.1-sol", 1, 0.3, 30, 0),
      row("claude-code", "claude-opus-5-5", 0.01, 0.2, 8, 0.3), row("codex-scripted", "gpt-6.1-sol", 0.2, 0.05, 3, 0),
      ...(n % 9 === 0 ? [row("t3-code", "", 0.1, 0.05, 4, 0), row("agy", "", 0.05, 0.02, 1, 0)] : []),
      ...(n % 4 === 0 ? [row("claude-code-scripted", "claude-haiku-5-5", 0.01, 0.1, 2, 0.2)] : [])]
    : [row("claude-code", n > 120 ? "claude-opus-5" : "claude-opus-5-5", 0.02, 1, 45, 1.5), row("codex-cli", "gpt-5.6-sol", 1.2, 0.3, 40, 0),
      ...(n % 6 === 0 ? [row("codex-desktop", "gpt-5.3-codex-spark", 0.2, 0.05, 2, 0)] : []),
      ...(n % 5 === 0 ? [row("claude-code", "claude-fable-5-1", 0.01, 0.2, 6, 0.4)] : [])];
}

export function spendApps(today: string, now: number) {
  const first = addDays(today, -200);
  const meta = { today, now, first_day: first, updated: now - 5 * 60_000 };
  function rows(sql: string) {
    const [from, to] = [...sql.matchAll(/toDate\('(\d{4}-\d{2}-\d{2})'\)/g)].map(m => m[1]!);
    const bucket = sql.includes("toStartOfMonth(day)") ? "month" : sql.includes("toMonday(day)") ? "week" : "day";
    const out: object[] = [];
    for (let d = from! < first ? first : from!; d <= to!; d = addDays(d, 1)) {
      const n = Math.round((Date.parse(today) - Date.parse(d)) / 86_400_000);
      for (const [project, w] of PROJECTS) for (const r of day(w, n)) out.push({ period: bucketOf(d, bucket), project, ...r });
    }
    return out;
  }
  /** The fake ClickHouse answer for a spend query, or undefined for any other query. */
  return (sql: string) => !sql.includes("usage_daily") ? undefined : sql.includes("first_day") ? [meta] : rows(sql);
}
