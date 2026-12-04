import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { parseExport, type Row, type Series } from "./evaluate";

type Source = {
  provider: Series["provider"]; meter: string; window: string; account_segment: number | null;
  observed_ms: number; available_ms: number | null; used_pct: number; reset_ms: number | null;
};
type Group = Omit<Series, "start" | "end">;
const sourceFields = ["provider", "meter", "window", "account_segment", "observed_ms", "available_ms", "used_pct", "reset_ms"];

function normalize(path: string, cutoff: number) {
  const input = readFileSync(path, "utf8");
  const qualified = new Map<string, Group>(), sensitivity = new Map<string, Group>();
  let rows = 0, duplicateRows = 0, conflictingTimestamps = 0, discardedTies = 0, ingestBeforeObserved = 0;
  for (const line of input.split("\n")) {
    if (!line) continue;
    const item = JSON.parse(line) as Source;
    if (!item || Object.keys(item).length !== sourceFields.length || !sourceFields.every(f => Object.hasOwn(item, f)))
      throw Error("Unexpected source fields");
    const { provider, meter, window, account_segment, observed_ms, available_ms, used_pct, reset_ms } = item;
    if (typeof provider !== "string" || typeof meter !== "string" || typeof window !== "string" ||
        (account_segment !== null && (!Number.isSafeInteger(account_segment) || account_segment < 1)) ||
        !Number.isSafeInteger(observed_ms) || (available_ms !== null && !Number.isSafeInteger(available_ms)) ||
        !Number.isFinite(used_pct) || used_pct < 0 || used_pct > 100 ||
        (reset_ms !== null && !Number.isSafeInteger(reset_ms))) throw Error("Invalid source row");
    const series = provider === "claude" && account_segment !== null && available_ms !== null ? qualified : sensitivity;
    const stableMeter = meter === "binding" ? `binding-${window}` : meter;
    const segment = account_segment ?? 1;
    const key = `${provider}/${stableMeter}/${segment}`;
    const group = series.get(key) ?? { provider, meter: stableMeter, segment, rows: [] };
    if (available_ms !== null && available_ms < observed_ms) ingestBeforeObserved++;
    group.rows.push({ at: observed_ms, available: Math.max(observed_ms, available_ms ?? observed_ms),
      pct: used_pct, reset: reset_ms });
    series.set(key, group);
    rows++;
  }

  function cohort(groups: Map<string, Group>) {
    const series = [...groups.values()].map(g => {
      g.rows.sort((a, b) => a.at - b.at || a.available - b.available);
      const kept: Row[] = [];
      for (let i = 0, end = 0; i < g.rows.length; i = end) {
        const first = g.rows[i]!;
        let conflict = false, tied = false;
        end = i + 1;
        while (end < g.rows.length && g.rows[end]!.at === first.at) {
          const variant = g.rows[end++]!;
          if (variant.pct !== first.pct || variant.reset !== first.reset) {
            conflict = true;
            if (variant.available === first.available) tied = true;
          }
        }
        duplicateRows += end - i - 1;
        if (conflict) conflictingTimestamps++;
        if (tied) discardedTies++;
        else kept.push(first);
      }
      return { ...g, start: g.rows[0]!.at, end: cutoff, rows: kept };
    });
    return parseExport({ cutoff, series });
  }
  const q = cohort(qualified), s = cohort(sensitivity);
  return { qualified: q, sensitivity: s, audit: { rows, duplicateRows, conflictingTimestamps, discardedTies,
    ingestBeforeObserved, sourceSha256: createHash("sha256").update(input).digest("hex"),
    qualifiedRows: q.series.reduce((n, g) => n + g.rows.length, 0),
    sensitivityRows: s.series.reduce((n, g) => n + g.rows.length, 0),
  } };
}

try {
  const [src, utc, qualified, sensitivity] = Bun.argv.slice(2);
  if (!src || !utc || !qualified || !sensitivity) throw Error("Missing argument");
  const result = normalize(src, Date.parse(utc));
  for (const [out, value] of [[qualified, result.qualified], [sensitivity, result.sensitivity]] as const)
    writeFileSync(out, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify(result.audit));
} catch {
  console.error("Normalization failed. Check the bounded numeric source and the two fresh output paths.");
  process.exitCode = 1;
}
