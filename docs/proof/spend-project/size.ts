// How a click on a project can get its numbers, measured both ways on invented rows before one was chosen:
//   inside: every project's own parts come with the range's answer, and a click asks for nothing.
//   asked:  `&project=` is its own question, answered from rows that are kept or read again.
// From the repo root: bun docs/proof/spend-project/size.ts
import { addDays, spendAll, spendDays, spendRowsSQL, type SpendQueryRow } from "../../../src/dashboard/spend";
import { PAGE_SPANS, type PageSpan } from "../../../src/spend/answer";
import { SATURDAY, spendDashboard, usage, type Usage } from "../../../tests/dashboard/fixtures/spend";
import { israelDay } from "../../../src/usage-daily/types";

const today = israelDay(SATURDAY), now = SATURDAY + 37 * 60_000;
/** 400 days, `keys` rows a day over `names` projects: most of the work in a few of them. */
const rows = (keys: number, names: number): Usage[] => Array.from({ length: 400 * keys }, (_, i) => {
  const r = (n: number) => Number(Bun.hash.wyhash(`${i}-${n}`) % 1_000_000n) / 1e6, k = Math.floor(r(1) * 6);
  return usage(addDays(today, -Math.floor(i / keys)), "invented-" + Math.floor(r(2) * r(3) * names), ["t3-stamped", "claude-code", "claude-code-scripted", "codex-cli", "codex-scripted", "codex-desktop"][k]!,
    ["claude-opus-5-5", "claude-sonnet-5", "claude-haiku-5-5", "gpt-6.1-sol", "gpt-5.6-sol", "gpt-reserve"][k]!, Math.round(r(4) * 60e6), { input: 9000, output: 4000 });
});
for (const [name, keys, names] of [["a usual store", 60, 60], ["a large one", 220, 120]] as const) {
  const d = spendDashboard({ rows: rows(keys, names), now: () => now });
  console.log(`\n${name}: ${keys} rows a day, ${names} projects`);
  for (const span of Object.keys(PAGE_SPANS) as PageSpan[]) {
    const a = await (await d.ask("/api/spend-page?span=" + span)).json() as any, plain = { ...a, rows: a.rows.map(({ parts, costs, ...r }: any) => r) };
    const size = (x: unknown) => { const s = JSON.stringify(x); return `${(s.length / 1000).toFixed(0)} KB (${(Bun.gzipSync(s).length / 1000).toFixed(0)} gzip)`; };
    // The second way: the same rows counted for one project only.
    const meta = { today, now, first_day: addDays(today, -399), updated: now }, { from, to } = spendDays(span, today, meta.first_day), view = { from, to, bucket: PAGE_SPANS[span] };
    const one = (await d.queryJSON<SpendQueryRow>(spendRowsSQL(from, to, view.bucket))).filter((r) => r.project === a.rows[0].project);
    const start = performance.now(), asked = spendAll(one, meta, span, view), count = performance.now() - start;
    console.log(`  ${span}: without ${size(plain)}, with every project inside ${size(a)}; asked: ${size({ total: asked.total, models: asked.models, periods: asked.periods })} a click, counted in ${count.toFixed(1)} ms`);
  }
}
