// Only allowlisted metadata is printed; malformed/partial records are counted, never echoed.
import { existsSync, readFileSync } from 'node:fs';
const file = process.argv[2];
const groups = new Map();
let invalid = 0;
const phases = ['spawn', 'startup cancelled', 'startup failed', 'ready', 'reload', 'stop', 'exit', 'prewarm drain', 'wait for exit', 'directory removal'];
const suites = ['default', 'base', 'candidate', 'property'];
// Keep aligned with recordPhase; legacy names remain valid for trusted-base records.
const events = [
  'Starting ClickHouse', 'starting up', 'Available RAM', 'Writing pid', 'Set max number of threads', 'Generating new RSA key pair.', 'Requested any available port', 'Loading configuration', 'Initializing DateLUT.', 'Initialized DateLUT',
  "Configuration parameter 'interserver_http_host'", 'Initializing interserver credentials.',
  'DNS cache', 'Updating DNS cache', 'Updated DNS cache', 'DNS caching disabled', 'Update period',
  'Loading config', 'Loaded config', 'Loading metadata', 'Loaded metadata.',
  'Parsed metadata', 'Start asynchronous loading of databases',
  'Listening for replica communication (interserver)', 'Listening for http://',
  'Listening for native protocol (tcp)', 'Listening for MySQL compatibility protocol',
  'Listening for PostgreSQL compatibility protocol', 'Listening for', 'Ready for connections.',
];
let lines = [];
try { if (file && existsSync(file)) lines = readFileSync(file, 'utf8').split('\n').filter(Boolean); }
catch { invalid++; } // Diagnostics must not fail an otherwise passing CI job.
for (const line of lines) {
  try {
    const row = JSON.parse(line);
    const suite = row?.suite ?? 'default'; // Older helpers emitted no label.
    if (!row || !Number.isInteger(row.pid) || !phases.includes(row.phase) || !suites.includes(suite) || !Number.isFinite(row.ms) || row.ms < 0) throw Error();
    const milestones = (row.milestones ?? []).map(m => {
      if (!events.includes(m.event) || !Number.isFinite(m.ms)) throw Error();
      return `${m.event}=${m.ms}ms`;
    });
    console.log(`local clickhouse phase: suite=${suite} pid=${row.pid} phase=${row.phase} ms=${row.ms}${milestones.length ? ' startup: ' + milestones.join(', ') : ''}`);
    const key = `${suite}:${row.phase}`;
    const group = groups.get(key) ?? { suite, phase: row.phase, values: [] };
    group.values.push(row.ms);
    groups.set(key, group);
  } catch { invalid++; }
}
for (const { suite, phase, values } of groups.values()) {
  values.sort((a, b) => a - b);
  const percentile = p => values[Math.max(0, Math.ceil(p * values.length) - 1)];
  console.log(`local clickhouse phases: suite=${suite} phase=${phase} n=${values.length} p50_ms=${percentile(.5)} p95_ms=${percentile(.95)} max_ms=${values.at(-1)} over_2s=${values.filter(v => v > 2000).length}`);
}
console.log(`local clickhouse phases: invalid=${invalid}`);
if (!groups.size) console.log('local clickhouse phases: NO_SAMPLES (not proof of fast startup)');
