import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHandler } from '../../src/dashboard/server';
import { labelHash } from '../../src/lib/hash';
import { enrich } from '../../src/usage/projection';
import { fakeHub, state } from '../fable/fixtures';

const hour = 3_600_000;
const iso = (at: number) => new Date(at).toISOString();

// Dec 8 active weekly Claude series, shifted to the fixture clock. The first reading
// (00:00:03.374 UTC, 79% used), short-span reading (00:12:29.013 UTC, 80% used) and
// Fri 19:00 UTC reset are recorded. The long-span reading (00:15:10.402 UTC, 80% used) is synthetic.
export async function replay(override?: { shortSpan?: boolean; unknownIdleReset?: boolean; unconfirmedRouting?: boolean; clock?: number }) {
  const first = Math.floor((override?.clock ?? Date.now()) / 1000) * 1000 + 374;
  const now = first + (override?.shortSpan ? 745_639 : 907_028);
  const reset = first + 91 * hour - 3374;
  const rows = [
    { credential: labelHash('a'), meter: 'weekly', at: first, u: .79, reset: reset / 1000, available: first },
    { credential: labelHash('a'), meter: 'weekly', at: now, u: .80, reset: reset / 1000, available: now },
  ];
  const history = rows.map(r => ({
    label: r.credential, window: 'weekly' as const, observed_at: iso(r.at), pct: r.u * 100, resets_at: iso(reset),
  }));
  const dir = await mkdtemp('.local-prediction-');
  try {
    const hub = fakeHub();
    const files = hub.obs.map((c, i) => ({
      ...c, provider: 'claude', account_type: 'oauth',
      quota: { observed_at: iso(now), signals: {
        'Anthropic-Ratelimit-Unified-7d-Utilization': String(i ? 0 : .80),
        ...(i && override?.unknownIdleReset ? {} : {
          'Anthropic-Ratelimit-Unified-7d-Reset': String((reset + i * 19 * hour) / 1000),
        }),
        'Anthropic-Ratelimit-Unified-7d-Status': 'allowed',
      } },
      model_quotas: {},
    }));
    // The full sibling and its later reset are synthetic.
    Object.assign(hub.obs[0]!, files[0]);
    Object.assign(hub.obs[1]!, files[1]);
    const path = join(dir, 'state.json');
    const routing = { mode: 'off', applied: override?.unconfirmedRouting ? 'APPLYING' : 'OFF',
      ranks: { [labelHash('a')]: 0, [labelHash('b')]: 1 } };
    await writeFile(path, JSON.stringify({ ...state(), ...routing }));
    const samples = rows;
    const handle = createHandler({
      logins: ['owner'], origin: 'https://dash.test', secret: 's', hub,
      path, events: join(dir, 'events.jsonl'),
      m4: async () => ({ state: 'missing', usage: null, fetched_at: null }),
      ch: { queryJSON: async <T>(sql: string) => (sql.includes(' AS available') ? samples
        : sql.includes('INTERVAL 24 HOUR') ? samples.map(r => ({ ...r, window: r.meter }))
        : sql.includes('AS now') ? [{ now }] : []) as T[] },
    });
    const response = await handle(new Request('https://dash.test/api/overview', { headers: { 'Tailscale-User-Login': 'owner' } }));
    return { dashboard: await response.json(), writer: enrich({ files, routing }, history.slice(-samples.length), now), now };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
