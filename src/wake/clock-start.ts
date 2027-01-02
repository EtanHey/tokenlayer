import { obj, WINDOW_IDS } from "../usage/vendor-transfer";
import { safeTitle } from "./back";

const minute = 60_000, week = 7 * 24 * 60 * minute;
type Reading = { at: number; reset: number | null };
type Clock = Reading & { first: Reading | null; told: number | null };
type Clocks = Record<string, Clock>;
const nullable = (v: unknown) => v === null || Number.isFinite(v);
export function readClocks(value: unknown): Clocks {
  if (value === undefined) return {};
  if (obj(value) !== value || !Object.values(value).every(c =>
    Number.isFinite(c?.at) && nullable(c.reset) && nullable(c.told) &&
    (c.first === null || Number.isFinite(c.first?.at) && c.first.at <= c.at && nullable(c.first.reset))))
    throw Error("clock memory unreadable");
  return value as Clocks;
}

const date = (v: unknown) => typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) ? Date.parse(v) : NaN;
const list = (v: unknown) => Array.isArray(v) ? v.map(obj) : [];
const instructions = {
  codex: "Codex. One first message: lowest model and effort, one word, no tools.",
  gemini: "Antigravity, Gemini models. One first message: Gemini Hydrogen, low effort, one word, no tools.",
  other: "Antigravity, Claude and GPT models. One first message: Claude Sonnet, low effort, one word, no tools.",
};

export function clockStart(usage: unknown, previous: Clocks, now: number) {
  const memory = { ...previous }, due = new Map<string, string>();
  const file = obj(usage), vendors = obj(file.vendors);
  if (!Array.isArray(file.accounts) && !vendors.codex && !vendors.antigravity) throw Error("usage unreadable");
  function look(key: string, words: string, observed: unknown, pct: unknown, resets: unknown) {
    const at = date(observed), reset = resets === null ? null : date(resets), last = previous[key];
    if (!Number.isFinite(at) || !nullable(reset) || typeof pct !== "number" || !(pct >= 0 && pct <= 100) ||
      last && at <= last.at) return;
    const standing = reset !== null && reset === last?.reset;
    if (pct > 0 || standing) {
      memory[key] = { at, reset, first: null, told: null };
      return;
    }
    const told = last?.told ?? null;
    const candidate = reset === null || Math.abs(reset - at - week) <= 10 * minute;
    // Allow a minute of rounding in the movement, independently of the ten-minute window around a week.
    // Compare the whole interval. A rounding allowance per poll would accumulate.
    const anchor = last?.first;
    const tracks = anchor && (reset === null ? anchor.reset === null :
      anchor.reset !== null && reset > anchor.reset && Math.abs((reset - anchor.reset) - (at - anchor.at)) <= minute);
    const first = !candidate ? null : tracks ? anchor : { at, reset };
    const next = memory[key] = { at, reset, first, told };
    if (first === null || at - first.at < 4 * minute || told !== null && now - told < 120 * minute) return;
    const time = new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z");
    due.set(key, `### tokenlayer-wake → @orc — ${time} reset landed, clock not started: ${words}`);
    next.told = now;
  }
  for (const a of list(file.accounts)) {
    if (a.stale !== false || typeof a.label !== "string") continue;
    const label = safeTitle(a.label);
    if (label) look("claude:" + a.label, `Claude account ${label}. Only the hub chooses the account, so @tokenlayer-lead looks.`,
      a.weekly_observed_at, a.weekly_pct, a.weekly_resets_at);
  }
  for (const key of ["codex", "gemini", "other"] as const) {
    const vendor = obj(key === "codex" ? vendors.codex : vendors.antigravity);
    if (vendor.stale !== false) continue;
    const w = list(vendor.windows).find(w =>
      (key === "codex" ? WINDOW_IDS.codex.some(id => id === w.id) : w.id === key) &&
      (w.window === "7d" || w.window === "weekly" || w.window == null && w.kind === "weekly"));
    if (w) look(key, instructions[key], vendor.observed_at, w.pct, w.resets_at);
  }
  return { memory, due };
}
