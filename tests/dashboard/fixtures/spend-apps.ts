// A made-up daily history for Spend across every app, relative to today (the fixed-date audit): ~200 days in three eras,
// Codex CLI first, then Claude Code, then T3 Code for the last 60 days, growing about 50x from the oldest month to the
// newest (so the early months are small, as in the real history), and today's month only part done. One worktree twin
// (cmuxlayer.wt) folds into its repo, and orchestrator alone has a few % unpriced. T3 Claude rows in the last 31 days
// carry T3's own stamp (`t3-stamped`); older ones are legacy `t3-code` rows that cannot tell T3 from another SDK app. Public repo names only; no real numbers.
// `spendApps` returns a fake ClickHouse for the two spend queries: it reads the day range and bar from the SQL it is given.
import { addDays, bucketOf } from "../../../src/dashboard/spend";

const PROJECTS: readonly (readonly [string, number])[] = [
  ["brainlayer", 9], ["tokenlayer", 7], ["golems", 6], ["voicelayer", 5], ["orchestrator", 4], ["skill-creator", 3],
  ["cmuxlayer", 2], ["cmuxlayer.wt", 0.8], ["etanheyman.com", 1], ["(other)", 0.6], ["", 0.2],
  ...Array.from({ length: 28 }, (_, i): [string, number] => [`sandbox-${String(i + 1).padStart(2, "0")}`, 0.05 + i * 0.004]),
];
const M = 1e6;
/** One day's rows for a project of weight w, on day number n back from today (0 = today). */
function day(w: number, n: number) {
  const t3era = n < 60, codexEra = n > 130, k = w * (1 + ((n * 7) % 5) / 10) * Math.exp(-n / 38);
  const row = (client: string, model: string, input: number, output: number, cacheRead: number, cacheWrite: number) =>
    ({ client, model, harness: client.startsWith("t3-") ? "t3" : client === "agy" ? "antigravity" : client.split("-")[0],
      input: Math.round(input * k * M), output: Math.round(output * k * M), cache_read: Math.round(cacheRead * k * M),
      cache_write: Math.round(cacheWrite * k * M), reasoning: Math.round(output * k * M / 5), messages: Math.round(40 * k) });
  return t3era
    ? [row(n < 31 ? "t3-stamped" : "t3-code", "claude-opus-5-5", 0.02, 1.5, 70, 2), row("t3-code", "gpt-6.1-sol", 1, 0.3, 30, 0),
      row("claude-code", "claude-opus-5-5", 0.01, 0.2, 8, 0.3), row("codex-scripted", "gpt-6.1-sol", 0.2, 0.05, 3, 0),
      ...(n % 9 === 0 ? [row("t3-code", "", 0.02, 0.01, 0.8, 0), row("agy", "", 0.01, 0.005, 0.2, 0)] : []),
      ...(n % 4 === 0 ? [row("claude-code-scripted", "claude-haiku-5-5", 0.01, 0.1, 2, 0.2)] : [])]
    : codexEra ? [row("codex-cli", "gpt-5.6-sol", 1.5, 0.4, 60, 0), row("claude-code", "claude-opus-5", 0.01, 0.2, 8, 0.3),
      ...(n % 6 === 0 ? [row("codex-desktop", "gpt-5.3-codex-spark", 0.2, 0.05, 2, 0)] : [])]
    : [row("claude-code", n > 120 ? "claude-opus-5" : "claude-opus-5-5", 0.02, 1, 45, 1.5), row("codex-cli", "gpt-5.6-sol", 0.4, 0.1, 12, 0),
      ...(n % 6 === 0 ? [row("codex-desktop", "gpt-5.3-codex-spark", 0.2, 0.05, 2, 0)] : []),
      ...(n % 5 === 0 ? [row("claude-code", "claude-fable-5-1", 0.01, 0.2, 6, 0.4)] : [])];
}

/** `firstBack`: how many days before today the records start (200 by default; a small one makes a new history). */
export function spendApps(today: string, now: number, firstBack = 200) {
  const first = addDays(today, -firstBack);
  const meta = { today, now, first_day: first, updated: now - 5 * 60_000 };
  function rows(sql: string) {
    const [from, to] = [...sql.matchAll(/toDate\('(\d{4}-\d{2}-\d{2})'\)/g)].map(m => m[1]!);
    const bucket = sql.includes("toStartOfMonth(day)") ? "month" : sql.includes("toMonday(day)") ? "week" : "day";
    const out: object[] = [];
    for (let d = from! < first ? first : from!; d <= to!; d = addDays(d, 1)) {
      const n = Math.round((Date.parse(today) - Date.parse(d)) / 86_400_000);
      for (const [project, w] of PROJECTS) {
        const rows = day(w, n);
        // orchestrator also runs a model with no list price, a few % of its tokens: the one starred row.
        if (project === "orchestrator") rows.push({ ...rows[0]!, client: "codex-cli", harness: "codex", model: "gpt-reserve",
          input: Math.round(rows[0]!.input / 8), output: Math.round(rows[0]!.output / 8), cache_read: Math.round(rows[0]!.cache_read / 8), cache_write: 0 });
        for (const r of rows) out.push({ period: bucketOf(d, bucket), project, ...r });
      }
    }
    return out;
  }
  /** The fake ClickHouse answer for a spend query, or undefined for any other query. */
  return (sql: string) => !sql.includes("usage_daily") ? undefined : sql.includes("first_day") ? [meta] : rows(sql);
}
