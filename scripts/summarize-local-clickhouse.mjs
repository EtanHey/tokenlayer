// Timing records contain numeric process metadata and allowlisted event names only.
import { existsSync, readFileSync } from 'node:fs';
const file = process.argv[2];
if (!file || !existsSync(file)) {
  console.log('local clickhouse phases: NO_SAMPLES (not proof of fast startup)');
} else {
  const groups = new Map();
  const phases = ['spawn', 'startup cancelled', 'startup failed', 'ready', 'reload', 'stop', 'exit', 'prewarm drain'];
  const events = ['Starting ClickHouse', 'Loading configuration', 'DNS cache', 'Listening for', 'Ready for connections.'];
  for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    const row = JSON.parse(line);
    if (!Number.isInteger(row.pid) || !phases.includes(row.phase) || !Number.isFinite(row.ms) || row.ms < 0) throw Error('invalid phase record');
    const milestones = (row.milestones ?? []).map(m => {
      if (!events.includes(m.event) || !Number.isFinite(m.ms)) throw Error('invalid milestone');
      return `${m.event}=${m.ms}ms`;
    });
    console.log(`local clickhouse phase: pid=${row.pid} phase=${row.phase} ms=${row.ms}${milestones.length ? ' startup: ' + milestones.join(', ') : ''}`);
    const values = groups.get(row.phase) ?? [];
    values.push(row.ms);
    groups.set(row.phase, values);
  }
  for (const [phase, values] of groups) {
    values.sort((a, b) => a - b);
    const percentile = p => values[Math.max(0, Math.ceil(p * values.length) - 1)];
    console.log(`local clickhouse phases: phase=${phase} n=${values.length} p50_ms=${percentile(.5)} p95_ms=${percentile(.95)} max_ms=${values.at(-1)} over_2s=${values.filter(v => v > 2000).length}`);
  }
  if (!groups.size) console.log('local clickhouse phases: NO_SAMPLES (not proof of fast startup)');
}
