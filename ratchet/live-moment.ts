// What else the Mac and its ClickHouse were doing while ch_live_query_p95_ms was timed, so a red post says why.
// Read before the first timed run, between runs and after the last, never during one: a reading cannot slow a run.
import { loadavg } from 'node:os';
import type { ClickHouse } from '../src/lib/clickhouse';

/**
 * All readings of one table together may take BUDGET_MS; the one that uses it up is cut off and is that table's last.
 * Hanging up does not stop it on the server, which ends it by itself after LIMIT, so the probe waits that long before
 * the next timed run. Two tables, a second of reading and a second of waiting each: 4 s at most, which the row's
 * timeout_s allows for on top of the 30 s for the runs.
 */
const BUDGET_MS = 1_000, GONE_MS = 1_000;
const LIMIT = 'SETTINGS max_execution_time=1';

type Source = { sql: string; seen: number; spentMs: number; missing: string; count: number; size: number; kind: string };
const source = (sql: string): Source => ({ sql, seen: 0, spentMs: 0, missing: 'failed', count: 0, size: 0, kind: '' });

/** Why a reading is missing, in fixed words: error text may carry connection details. */
const reason = (e: unknown, signal: AbortSignal) =>
  signal.aborted || /exception 159\b/.test(String(e)) ? 'timed out' : /exception 497\b/.test(String(e)) ? 'no right' : 'failed';

export class LiveLoad {
  private load = 0;
  sample() { this.load = Math.max(this.load, loadavg()[0]!); }
  say() { return `load ${this.load.toFixed(1)}`; }
}

export class LiveMoment {
  private taken = 0;
  private readonly load = new LiveLoad();
  private readonly merges = source(`SELECT count(), sum(total_size_bytes_compressed) FROM system.merges ${LIMIT}`);
  private readonly queries: Source;

  /** `own` starts the query id of everything the probe itself sends, so it never counts itself. Query text is never read. */
  constructor(private readonly ch: Pick<ClickHouse, 'exec'>, private readonly own: string) {
    this.queries = source(`SELECT count(), max(elapsed), argMax(query_kind, elapsed) FROM system.processes WHERE NOT startsWith(query_id, '${own}') ${LIMIT}`);
  }

  async read(): Promise<void> {
    this.taken++;
    this.load.sample();
    await Promise.all([this.readOne(this.merges, 'merges'), this.readOne(this.queries, 'queries')]);
  }

  private async readOne(s: Source, name: string): Promise<void> {
    if (s.spentMs >= BUDGET_MS) return;
    const signal = AbortSignal.timeout(Math.ceil(BUDGET_MS - s.spentMs)), start = performance.now();
    try {
      const [count, size, kind = ''] = (await this.ch.exec(s.sql, { queryId: `${this.own}${name}-${this.taken}`, signal })).replace(/\n$/, '').split('\t');
      if (!/^\d+$/.test(count ?? '') || !size || !Number.isFinite(Number(size))) throw Error('unreadable');
      s.seen++;
      s.count = Math.max(s.count, Number(count));
      if (Number(size) > s.size) { s.size = Number(size); s.kind = /^[A-Za-z]+$/.test(kind) ? kind : ''; }
      s.spentMs += performance.now() - start;
    } catch (e) {
      s.missing = reason(e, signal);
      s.spentMs += performance.now() - start;
      if (s.missing === 'timed out') { s.spentMs = BUDGET_MS; await Bun.sleep(GONE_MS); }
    }
  }

  /** The most seen at any one reading. */
  say(): string {
    const part = (s: Source, one: string, many: string, detail: string) => !s.seen ? `${many} not read (${s.missing})`
      : (s.count ? `at most ${s.count} ${s.count === 1 ? one : many} at once${detail}` : `no ${many}`)
        + (s.seen < this.taken ? ` (read ${s.seen} of ${this.taken} times)` : '');
    const mb = this.merges.size / 1e6, { size: seconds, kind } = this.queries;
    return [
      this.load.say(),
      part(this.merges, 'merge', 'merges', ` (${mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.ceil(mb)} MB`})`),
      part(this.queries, 'other query', 'other queries', `, the longest ${seconds < 0.1 ? 'under 0.1' : seconds.toFixed(1)} s${kind ? ` (${kind})` : ''}`),
    ].join('; ');
  }
}
