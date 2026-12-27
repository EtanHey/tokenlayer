// What tokens would cost at each vendor's public API list price, for Spend by project. The subscriptions are flat-rate, so
// this is a yardstick, never a bill. A model missing here is unpriced: its tokens still count, its cost is unknown, and the
// page says what share is unpriced. Nothing is guessed from a similar name.
//
// Rates are US dollars per million tokens, standard tier (no batch, flex, fast or priority), short context:
// - Long-context surcharges (OpenAI above 272K input tokens, Claude Haiku 5.5 above 100K) are not applied: daily totals
//   keep no per-request prompt size. Cache writes use the shortest-lived write price (Claude 5 minutes, OpenAI 30 minutes).
//   Both make the figure a floor, never an overstatement.
// - Reasoning (thinking) tokens are already inside output tokens for both vendors (Codex: total = input + output with
//   reasoning_output_tokens a part of output; Claude bills thinking as output), so they are never priced a second time.
// - `cacheWrite: null`: the vendor lists no separate write price for that model; written tokens are billed as input.
//
// Where the figures come from: T3 Code prices its usage page from LiteLLM's model_prices_and_context_window.json, which
// cites the vendors' pages; every figure except Claude 5.6 and GPT-6.3 Astra matches that file's first-party entry (read
// 2 Dec 2026), and all were checked against the vendor page named in `source` on the date in `checked`. No Gemini model appears in tokenlayer's history
// (agy records no model id), so no Google prices are listed; agy tokens show as unpriced.

export type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number | null };
export type Price = Rates & { model: string; vendor: "anthropic" | "openai"; source: string; checked: string };

const ANTHROPIC = "https://platform.claude.com/docs/en/about-claude/pricing";
const OPENAI = "https://developers.openai.com/api/docs/pricing";
const ANTHROPIC_CHECKED = "2026-12-22";
const OPENAI_CHECKED = "2026-12-27";

const a = (model: string, input: number, output: number, cacheRead: number, cacheWrite: number): Price =>
  ({ model, vendor: "anthropic", input, output, cacheRead, cacheWrite, source: ANTHROPIC, checked: ANTHROPIC_CHECKED });
const o = (model: string, input: number, output: number, cacheRead: number, cacheWrite: number | null, source = OPENAI): Price =>
  ({ model, vendor: "openai", input, output, cacheRead, cacheWrite, source, checked: OPENAI_CHECKED });

/** One entry per model id. A Claude id may carry a date suffix ("claude-haiku-4-5-20251001"); nothing else matches loosely. */
export const PRICES: readonly Price[] = [
  // Anthropic: the claude-api skill's model table (cached 3 Nov 2026) and the pricing page. Cache read is 0.1x input
  // except where the page says otherwise; a 5-minute cache write is 1.25x input.
  a("claude-fable-5-2", 8, 40, 0.2, 10),
  a("claude-fable-5-1", 10, 50, 0.25, 12.5),
  a("claude-fable-5", 10, 50, 1, 12.5),
  a("claude-opus-5-6", 4, 20, 0.2, 5),
  a("claude-opus-5-5", 4, 20, 0.2, 5),
  a("claude-opus-5", 5, 25, 0.5, 6.25),
  a("claude-opus-4-8", 5, 25, 0.5, 6.25),
  a("claude-opus-4-7", 5, 25, 0.5, 6.25),
  a("claude-opus-4-6", 5, 25, 0.5, 6.25),
  a("claude-sonnet-5-6", 2, 10, 0.1, 2.5),
  a("claude-sonnet-5-5", 2, 10, 0.1, 2.5),
  a("claude-sonnet-5", 2, 10, 0.2, 2.5),
  a("claude-sonnet-4-6", 3, 15, 0.3, 3.75),
  a("claude-haiku-5-5", 0.1, 0.5, 0.01, 0.125),
  a("claude-haiku-4-5", 1, 5, 0.1, 1.25),
  // OpenAI: the pricing page's Standard table, short context (<= 272K input tokens), 30-minute write.
  o("gpt-6.3-astra", 8, 40, 0.4, 10),
  o("gpt-6.2-sol", 2, 10, 0.1, 2.5),
  o("gpt-6.1-sol", 2, 10, 0.1, 2.5),
  o("gpt-6-sol", 2, 10, 0.2, 2.5),
  o("gpt-6-astra", 10, 50, 1, 12.5),
  o("gpt-6.1-terra", 1, 5, 0.05, 1.25),
  o("gpt-6-luna", 0.1, 0.5, 0.01, 0.125),
  o("gpt-5.6-sol", 5, 30, 0.5, 6.25),
  o("gpt-5.6-terra", 2, 12, 0.2, 2.5),
  o("gpt-5.6-luna", 0.2, 1.2, 0.02, 0.25),
  o("gpt-5.5", 5, 30, 0.5, null),
  o("gpt-5.4", 2.5, 15, 0.25, null),
  o("gpt-5.4-mini", 0.75, 4.5, 0.075, null),
  o("gpt-5.2-codex", 1.75, 14, 0.175, null, "https://developers.openai.com/api/docs/models/gpt-5.2-codex"),
];
// Seen in the history and deliberately unpriced (2 Dec 2026): gpt-5.3-codex-spark (not on the API price list),
// gpt-reserve and gpt-daybreak-blue-latest (not on the price list), codex-auto-review (Codex's own reviewer, no listed
// price), and rows with no model id ("" from T3 Code, Codex and agy).

const BY_MODEL = new Map(PRICES.map(p => [p.model, p]));

/** The list price for a model id, or null when it has none (unpriced). */
export function priceFor(model: string): Price | null {
  const id = model.trim().toLowerCase();
  return BY_MODEL.get(id) ?? (id.startsWith("claude-") ? BY_MODEL.get(id.replace(/-\d{8}$/, "")) ?? null : null);
}

export type TokenCounts = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** Dollars at list price. Reasoning is part of output and is not passed in. */
export function costOf(t: TokenCounts, p: Rates): number {
  return (t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead + t.cacheWrite * (p.cacheWrite ?? p.input)) / 1e6;
}

/** The sources the page cites under the cost column: one line per vendor, with the date checked. */
export const PRICE_SOURCES = [
  { vendor: "Anthropic", url: ANTHROPIC, checked: ANTHROPIC_CHECKED },
  { vendor: "OpenAI", url: OPENAI, checked: OPENAI_CHECKED },
] as const;
