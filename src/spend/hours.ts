import { spendAll, spendRowsSQL, type SpendMeta, type SpendQueryRow, type SpendView } from "../dashboard/spend";
import { DAILY_COUNTERS } from "../usage-daily/types";

/** A single snapshot for the daily answer, availability and (on a day request) the bars.
 * Compare signed differences before combining machines. A move can leave the grand total unchanged. */
export function pageRowsSQL(view: SpendView, detail: boolean) {
  const daily = spendRowsSQL(view.from, view.to, view.bucket).split(" SETTINGS")[0];
  const where = `WHERE day >= toDate('${view.from}') AND day <= toDate('${view.to}')`;
  const keys = "day, machine, harness, client, project, model";
  const signed = (sign: string) => DAILY_COUNTERS.map(k => `${sign}toInt128(${k}) AS ${k}`).join(", ");
  const bars = detail ? `UNION ALL
    SELECT concat('hour:', toString(hour)), project, client, harness, model,
      sum(input_tokens), sum(output_tokens), sum(cache_read_tokens), sum(cache_creation_tokens), sum(reasoning_tokens), toUInt64(0)
    FROM tokenlayer.usage_hourly FINAL ${where} GROUP BY hour, project, client, harness, model` : "";
  return `${daily}
    UNION ALL
    SELECT concat('available:', toString(day)), '', '', '', '', 0, 0, 0, 0, 0, 0 FROM (
      SELECT ${keys}, max(active) AS used, ${DAILY_COUNTERS.map(k => `sum(${k}) = 0`).join(" AND ")} AS matches
      FROM (
        SELECT ${keys}, ${signed("")}, input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens > 0 AS active
        FROM tokenlayer.usage_daily FINAL ${where}
        UNION ALL
        SELECT ${keys}, ${signed("-")}, 0 AS active FROM tokenlayer.usage_hourly FINAL ${where}
      ) GROUP BY ${keys}
    ) GROUP BY day HAVING min(matches) AND max(used)
    ${bars}
    SETTINGS max_execution_time=5, enable_shared_storage_snapshot_in_query=1`;
}

export function pageBreakdown(raw: SpendQueryRow[], meta: SpendMeta, view: SpendView, detail: boolean) {
  const hourly_days = raw.filter(r => r.period.startsWith("available:")).map(r => r.period.slice(10)).sort();
  const rows = raw.filter(r => !r.period.includes(":"));
  if (!detail || !hourly_days.includes(view.from)) return { rows, hourly_days };
  const current = view.from === meta.today ? Number(new Intl.DateTimeFormat("en", {
    timeZone: "Asia/Jerusalem", hourCycle: "h23", hour: "2-digit",
  }).format(Number(meta.now))) : 24;
  const groups = Array.from({ length: 24 }, (): SpendQueryRow[] => []);
  for (const r of raw) if (r.period.startsWith("hour:")) groups[Number(r.period.slice(5))]!.push({ ...r, period: view.from });
  const label = (hour: number) => view.from + "T" + String(hour).padStart(2, "0") + ":00";
  const hours = groups.map((group, hour) => {
    const bar = spendAll(group, meta, "lastweek", view).periods[0]!;
    const start = label(hour);
    return { ...bar, start, end: start, from: start, in_progress: hour === current, future: hour > current,
      uncovered: hour > current ? [] : bar.uncovered };
  });
  // The same rows with the start of their bar, for the parts of each project.
  const hourRows = groups.flatMap((group, hour) => group.map(r => ({ ...r, period: label(hour) })));
  return { rows, hourly_days, hours, hourRows };
}
