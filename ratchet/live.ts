// Report-only probes, enabled on M1 after deployment; no CI or production writes.
import { statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { ClickHouse } from '../src/lib/clickhouse';
import { loadEnvFiles } from '../src/lib/env';
import { unreconciledSQL } from '../src/jev/unreconciled';
import { LIVE_QUERY_SQL, liveRatioSQL, shipperLagSQL } from './live-sql';
import { readUsageAge } from './usage-age';
import { HEARTBEAT_MACHINES, readHeartbeatAge, readHeartbeatFailing, type HeartbeatMachine } from './heartbeat-age';
import { burnSQL, burnVerdict, parsePoints, readReserve } from './burn';
import { readHubRefusals } from './hub-refusals';
import { readHubTruth } from './hub-truth';
import { readScalar } from './scalar';
import { LiveLoad, LiveMoment } from './live-moment';
import { Hub } from '../src/fable/io';
const env = loadEnvFiles(['~/.config/tokenlayer/hub.env', '~/.config/tokenlayer/clickhouse.env']);
const ch = ClickHouse.fromEnv(env);
const id = process.argv[2];
const scalar = (sql: string) => readScalar(ch, sql);
/**
 * How long the store took for one query, by its own clock: `elapsed_ns` in the answer's X-ClickHouse-Summary. It runs
 * from the request being there to the whole result being ready (the client sets wait_end_of_query). An answer without it
 * is MISSING: this program's clock is no stand-in, since on a busy Mac it also times this program waiting its turn.
 */
function storeMs(headers: Headers): number {
  let ns: unknown;
  try { ns = JSON.parse(headers.get('x-clickhouse-summary') ?? '').elapsed_ns; } catch { /* the check below */ }
  if (typeof ns !== 'string' || !/^[1-9]\d*$/.test(ns)) throw Error('the answer does not say how long the store took');
  return Number(ns) / 1e6;
}
/**
 * The live query answers with one line per session, its name (tabs and line ends escaped, may be empty) and a count, and
 * at least one. Nothing else was a run of it: an error can come with status 200 and stand after good lines.
 */
function checkLiveAnswer(text: string): void {
  if (!/^(?:[^\t\n]*\t[1-9]\d*\n)+$/.test(text)) throw Error("the answer is not the live query's result");
}
let value: number;
if (id === 'claude_burn_2h') {
  // Judged against a target computed fresh from the week left and orc's reserve: one JSON line that live-schedule reads.
  const reserve = readReserve(), nowS = Math.floor(Date.now() / 1000);
  if (reserve.from !== 'file') console.error(`claude_burn_2h: reserve ${reserve.pct}% (${reserve.from})`);
  console.log(JSON.stringify(burnVerdict(parsePoints(await ch.exec(burnSQL(nowS))), reserve, nowS)));
  process.exit(0);
} else if (id === 'm1_disk_free_gb') {
  const disk = statfsSync(homedir()); value = disk.bavail * disk.bsize / 1e9;
} else if (id === 'usage_json_age_s') {
  const age = readUsageAge();
  // 'skip': the M4 is asleep or just woke; live-schedule holds the row's state.
  if (age === 'skip') { console.log('skip'); process.exit(0); }
  value = age ?? NaN;
} else if (id?.startsWith('ship_heartbeat_age_s_')) {
  const machine = id.slice('ship_heartbeat_age_s_'.length) as HeartbeatMachine;
  if (!HEARTBEAT_MACHINES.includes(machine)) throw Error('unknown heartbeat machine');
  const age = await readHeartbeatAge(machine, (sql, signal) => ch.queryJSON(sql, signal));
  if (age && typeof age === 'object') { console.log(JSON.stringify(age)); process.exit(0); }
  // 'skip': the M4 is asleep, off the tailnet or just woke; live-schedule holds the row's state.
  if (age === 'skip') { console.log('skip'); process.exit(0); }
  value = age ?? NaN;
} else if (id?.startsWith('ship_heartbeat_failing_')) {
  const machine = id.slice('ship_heartbeat_failing_'.length) as HeartbeatMachine;
  if (!HEARTBEAT_MACHINES.includes(machine)) throw Error('unknown heartbeat machine');
  // One JSON line, like claude_burn_2h, so the posted line says which error classes; 'skip' holds the state.
  const m = await readHeartbeatFailing(machine, (sql) => ch.queryJSON(sql));
  console.log(m === 'skip' ? 'skip' : JSON.stringify(m));
  process.exit(0);
} else if (id === 'hub_refuses_with_room' || id === 'hub_tells_the_truth') {
  if (!env.CLIPROXY_MGMT_KEY) throw Error('management credential unavailable');
  // One JSON line, so the posted line names the models, or says what is wrong; the value "skip" holds the state.
  const hub = new Hub(env.TOKENLAYER_HUB_URL ?? 'http://127.0.0.1:8317', env.CLIPROXY_MGMT_KEY);
  console.log(JSON.stringify(await (id === 'hub_refuses_with_room' ? readHubRefusals(hub) : readHubTruth(hub))));
  process.exit(0);
} else if (id?.startsWith('hub_mgmt_latency_')) {
  if (!env.CLIPROXY_MGMT_KEY) throw Error('management credential unavailable');
  const samples: number[] = [], load = new LiveLoad();
  let timedOut = 0;
  const finish = (value: number | null, why: string): never => {
    load.sample();
    console.log(JSON.stringify({ value, say: `${why}; ${load.say()}` }));
    process.exit(0);
  };
  for (let i = 0; i < 20; i++) {
    load.sample();
    // Count the first 200 among the 20 at its actual duration, even above 1 s. Never retry an unconfirmed key.
    const limit = i === 0 ? 5000 : 1000;
    const signal = AbortSignal.timeout(limit);
    const start = performance.now();
    let response: Response | undefined;
    try {
      response = await fetch(`${env.TOKENLAYER_HUB_URL ?? 'http://127.0.0.1:8317'}/v8/management/credentials`, {
        headers: { Authorization: `Bearer ${env.CLIPROXY_MGMT_KEY}` }, signal, redirect: 'manual',
      });
      if (response.status !== 200) finish(null, `the hub answered ${response.status}`);
      if (!Array.isArray((await response.json() as { files?: unknown } | null)?.files)) finish(null, 'the hub answered 200 with no files list');
      samples.push(performance.now() - start);
    } catch (error) {
      if (!response) {
        if (!signal.aborted) finish(null, 'hub connection failed');
        if (!i) finish(null, 'no answer in 5 s');
      } else if (!signal.aborted) {
        finish(null, error instanceof SyntaxError ? 'the hub answered 200 with no files list' : 'hub connection broke during the 200 response');
      }
      samples.push(limit);
      // Eleven timeouts put even the tenth sample at or above one second.
      if (++timedOut === 11) finish(1000, `stopped after ${timedOut} of 20 timed out`);
    }
  }
  finish(samples.sort((a, b) => a - b)[id.includes('p50') ? 9 : 18]!, `${timedOut} of 20 timed out`);
} else if (id === 'shipper_live_lag_s') {
  value = await scalar(shipperLagSQL());
} else if (id === 'jev_unreconciled_24h') {
  value = await scalar(unreconciledSQL());
} else if (id === 'ch_live_query_trip_p95_ms') {
  const trips: number[] = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    const text = await ch.exec(LIVE_QUERY_SQL);
    trips.push(performance.now() - start);
    checkLiveAnswer(text);
  }
  value = trips.sort((a, b) => a - b)[18]!;
} else if (id === 'ch_live_query_p95_ms') {
  const own = `ratchet-live-${crypto.randomUUID()}-`, moment = new LiveMoment(ch, own);
  const times: number[] = [], trips: number[] = [];
  await moment.read();
  for (let i = 0; i < 20; i++) {
    let answer = new Headers();
    const start = performance.now();
    const text = await ch.exec(LIVE_QUERY_SQL, { queryId: `${own}run-${i}`, headers: (h) => { answer = h; } });
    trips.push(performance.now() - start);
    checkLiveAnswer(text);
    times.push(storeMs(answer));
    await moment.read();
  }
  // One JSON line, so the posted line says what else was going on; no `threshold`, so the row's own ceiling judges.
  // The trips by this program's clock are said and never judged: a busy Mac, or a slow way to the store, shows there.
  console.log(JSON.stringify({ value: times.sort((a, b) => a - b)[18]!, say: `20 trips took up to ${Math.max(...trips).toFixed(0)} ms here; ${moment.say()}` }));
  process.exit(0);
} else {
  value = await scalar(liveRatioSQL(id ?? ''));
}
if (!Number.isFinite(value) || value < 0) throw Error('missing live measurement');
console.log(value);
