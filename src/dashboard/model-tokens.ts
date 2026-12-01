// Keep the family rule in step with modelFamily in model-families.js.
const knownFamilies = ["fable", "opus", "sonnet", "haiku"] as const;
const familyColumn = (family: typeof knownFamilies[number]) =>
  family === "fable" ? "family_fable_tokens" : `${family}_tokens` as const;
const knownColumns = knownFamilies.map(familyColumn);
const columns = [...knownColumns, "other_tokens"] as const;
export type ModelTokenFields<T> = Partial<Record<typeof columns[number], T>>;

/** Separate chart totals from the legacy fable_tokens fields, which use different predicates. */
export function modelTokenSums(model: "model" | "r.model", tokens: "total_tokens" | "r.total_tokens") {
  const sums = knownFamilies.map(family =>
    `sumIf(${tokens}, match(${model}, '(?i)^claude-(?:[0-9][0-9.-]*-)?${family}(?:-|$)')) AS ${familyColumn(family)}`);
  return [...sums, `tokens - (${knownColumns.join(" + ")}) AS other_tokens`].join(",\n ");
}

export function modelTokenNumbers(row: ModelTokenFields<unknown>): ModelTokenFields<number> {
  return Object.fromEntries(columns.filter(column => row[column] != null).map(column => [column, Number(row[column])]));
}
