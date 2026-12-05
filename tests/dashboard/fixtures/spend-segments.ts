// A made-up daily history for Spend's per-segment inspection, relative to today (the fixed-date audit). Four cases in
// one history, each with its own projects so a test can name what it reads:
// - Claude's own records start mid-month two months back (`claudeFirst`), long after the history's first day: that month
//   and every earlier one lack Claude, which is not zero Claude use (the April Opus case).
// - Codex runs from the first day with three exact GPT ids, one of them a long id that must wrap on a phone.
// - The last two weeks add tiny Antigravity and generic-T3 (Other) slivers, well under 2 px of their day's bar.
// - Some rows carry no model id, which stay apart from ids the page has no family for.
// Public repo names only; no real numbers. `spendSegments` answers the two spend queries the way the fake ClickHouse in
// spend-apps.ts does: it reads the day range and bar from the SQL.
import { addDays, bucketOf } from "../../../src/dashboard/spend";

export const LONG_GPT = "gpt-5.3-codex-spark-preview-extended-context";
const M = 1e6;
const row = (client: string, harness: string, model: string, tokens: number) =>
  ({ client, harness, model, input: Math.round(tokens * 0.02), output: Math.round(tokens * 0.03), cache_read: Math.round(tokens * 0.95),
    cache_write: 0, reasoning: 0, messages: 10 });

/** The first day Claude was recorded: the 15th of the month two months before today's. */
export function claudeFirstDay(today: string) {
  const d = new Date(`${today.slice(0, 8)}01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 2);
  return addDays(d.toISOString().slice(0, 10), 14);
}

export function spendSegments(today: string, now: number, firstBack = 150) {
  const first = addDays(today, -firstBack), claudeFirst = claudeFirstDay(today);
  const meta = { today, now, first_day: first, updated: now - 5 * 60_000, agent_first: `${claudeFirst}|${first}|${first}` };
  function day(d: string) {
    const n = Math.round((Date.parse(today) - Date.parse(d)) / 86_400_000);
    const out: (ReturnType<typeof row> & { project: string })[] = [];
    const at = (project: string, r: ReturnType<typeof row>) => out.push({ project, ...r });
    at("brainlayer", row("codex-cli", "codex", "gpt-5.4", 40 * M));
    at("brainlayer", row("codex-cli", "codex", "gpt-5.4-mini", 3 * M));
    at("voicelayer", row("codex-scripted", "codex", LONG_GPT, 6 * M));
    if (d >= claudeFirst) {
      at("tokenlayer", row("claude-code", "claude", "claude-opus-5-5", 30 * M));
      at("tokenlayer", row("claude-code-scripted", "claude", "claude-haiku-5-5", 2 * M));
    }
    if (n < 14) {
      at("golems", row("t3-code", "claude", "claude-opus-5-5", 50 * M));
      // Slivers: about 0.1% of the day each, far under a 2 px part of a 76 px bar.
      at("skill-creator", row("t3-code", "antigravity", "", 0.12 * M));
      at("orchestrator", row("t3-code", "t3", "", 0.09 * M));
      at("orchestrator", row("t3-code", "t3", "kiro-credit", 0.05 * M));
    }
    return out;
  }
  function rows(sql: string) {
    const [from, to] = [...sql.matchAll(/toDate\('(\d{4}-\d{2}-\d{2})'\)/g)].map(m => m[1]!);
    const bucket = sql.includes("toStartOfMonth(day)") ? "month" : sql.includes("toMonday(day)") ? "week" : "day";
    const out: object[] = [];
    for (let d = from! < first ? first : from!; d <= to!; d = addDays(d, 1))
      for (const r of day(d)) out.push({ period: bucketOf(d, bucket), ...r });
    return out;
  }
  return (sql: string) => !sql.includes("usage_daily") ? undefined : sql.includes("first_day") ? [meta] : rows(sql);
}
