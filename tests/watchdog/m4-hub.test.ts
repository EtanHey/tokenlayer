import { describe, expect, test } from 'bun:test';
import { Watchdog, initialState, type Result } from '../../src/watchdog/m4-hub';

function world() {
  let time = 0, http = false, ping = false, backend = 'Running', expiry: string | null = null;
  let service = true, disconnected = true, fail = '';
  let peers: Record<string, unknown> = { hub: { DNSName: 'hub.example.invalid.', Online: true } };
  const calls: string[][] = [], logs: Record<string, unknown>[] = [], alerts: string[] = [];
  const state = initialState();
  const run = async (argv: string[]): Promise<Result> => {
    calls.push(argv);
    if (argv[0] === '/usr/bin/curl') return { code: http ? 0 : 6, stdout: http ? '401' : '000' };
    if (argv.includes('ping')) return { code: ping ? 0 : 1, stdout: '' };
    if (argv.includes('--json')) return { code: 0, stdout: JSON.stringify({ BackendState: backend, Self: { KeyExpiry: expiry }, Peer: peers }) };
    if (argv.includes('list')) return { code: 0, stdout: service ? '* (Connected) ABC-123 "Tailscale" [VPN:io.tailscale.ipn.macsys]' : '' };
    if (argv.includes('status')) return { code: 0, stdout: disconnected ? 'Disconnected\n' : 'Connected\n' };
    return { code: argv.includes(fail) ? 1 : 0, stdout: '' };
  };
  const watchdog = new Watchdog(state, { run, now: () => time, sleep: async ms => { time += ms; },
    log: async row => { logs.push(row); }, save: async () => {}, alert: async message => { alerts.push(message); } });
  return { watchdog, state, calls, logs, alerts, at: (t: number) => { time = t; },
    up: () => { http = true; }, down: () => { http = false; },
    peers: (value: Record<string, unknown>) => { peers = value; }, pingUp: () => { ping = true; },
    login: () => { backend = 'NeedsLogin'; }, expired: () => { expiry = new Date(-1000).toISOString(); },
    missing: () => { service = false; }, connected: () => { disconnected = false; }, fail: (s: string) => { fail = s; } };
}
const starts = (w: ReturnType<typeof world>) => w.calls.filter(c => c.includes('start'));
async function down(w: ReturnType<typeof world>) { await w.watchdog.check(); w.at(59_999); await w.watchdog.check(); }

describe('M4 watchdog (all commands injected)', () => {
  test('both must fail continuously for 60 seconds; 401 recovers and logs timings', async () => {
    const w = world(); await down(w); expect(starts(w)).toHaveLength(0);
    w.at(60_000); await w.watchdog.check(); expect(starts(w)).toEqual([['/usr/sbin/scutil', '--nc', 'start', 'ABC-123']]);
    w.at(90_000); w.up(); await w.watchdog.check();
    expect(w.logs).toContainEqual(expect.objectContaining({ event: 'recovered', outageMs: 90_000, restartRecoveryMs: 30_000 }));
    expect(w.state.downSince).toBeNull();
  });
  test('TSMP alone is sufficient; a recovery resets the failure threshold', async () => {
    const w = world(); await down(w); w.pingUp(); w.at(60_000); await w.watchdog.check();
    expect(starts(w)).toHaveLength(0); expect(w.state.downSince).toBeNull();
  });
  for (const reason of ['login', 'expired'] as const) test(`${reason} alerts without restarting, and deduplicates alerts`, async () => {
    const w = world(); w[reason](); await down(w); w.at(60_000); await w.watchdog.check(); await w.watchdog.check();
    expect(starts(w)).toHaveLength(0); expect(w.alerts).toHaveLength(1); expect(w.alerts[0]).toContain('BLOCKED');
  });
  for (const peer of [
    { DNSName: 'hub.example.invalid.', Online: false },
    { HostName: 'hub.example.invalid', Online: true, LastSeen: new Date(-300_001).toISOString() },
  ]) test(`offline/stale hub suppresses restarts and alerts once: ${JSON.stringify(peer)}`, async () => {
    const w = world(); w.peers({ hub: peer }); await down(w);
    for (const t of [60_000, 90_000, 360_000]) { w.at(t); await w.watchdog.check(); }
    expect(w.calls.some(c => c.includes('--nc'))).toBe(false);
    expect(w.state.restarts).toEqual([]); expect(w.alerts).toHaveLength(1);
    expect(w.alerts[0]).toContain('hub host offline per Tailscale; not restarting the M4 VPN');
    expect(w.alerts[0]).not.toContain('BLOCKED');
    expect(w.logs.filter(row => row.event === 'hub_peer_offline')).toHaveLength(1);
    w.up(); await w.watchdog.check(); w.down(); await w.watchdog.check();
    w.at(420_000); await w.watchdog.check(); expect(w.alerts).toHaveLength(2);
  });
  test('missing, unrelated or incomplete hub peer is unknown and never restarts', async () => {
    for (const peers of [{}, { other: { HostName: 'other.example.invalid', Online: true } },
      { hub: { HostName: 'hub.example.invalid' } }]) {
      const w = world(); w.peers(peers); await down(w); w.at(60_000); await w.watchdog.check();
      expect(w.calls.some(c => c.includes('--nc'))).toBe(false);
      expect(w.logs).toContainEqual(expect.objectContaining({ event: 'hub_peer_unknown' }));
      expect(w.alerts).toEqual([]);
    }
  });
  test('online hub matched by HostName restarts, offline diagnosis precedes give-up', async () => {
    const w = world(); w.peers({ hub: { HostName: 'hub.example.invalid', Online: true } });
    await down(w); w.at(60_000); await w.watchdog.check(); expect(starts(w)).toHaveLength(1);
    w.state.gaveUp = true; w.peers({ hub: { HostName: 'hub.example.invalid', Online: false } });
    w.at(90_000); await w.watchdog.check(); expect(w.alerts.at(-1)).not.toContain('BLOCKED');
    expect(w.logs.at(-1)?.event).toBe('hub_peer_offline');
  });
  test('fresh and zero LastSeen permit restart; unknown peer can become online', async () => {
    for (const lastSeen of [new Date(0).toISOString(), '0001-01-01T00:00:00Z']) {
      const w = world(); w.peers({}); await down(w); w.at(60_000); await w.watchdog.check();
      w.peers({ hub: { DNSName: 'HUB.EXAMPLE.INVALID.', Online: true, LastSeen: lastSeen } });
      await w.watchdog.check(); expect(starts(w)).toHaveLength(1);
    }
  });
  test('missing id fails loudly without stop/start', async () => {
    const w = world(); w.missing(); await down(w); w.at(60_000); await w.watchdog.check();
    expect(starts(w)).toHaveLength(0); expect(w.alerts[0]).toContain('VPN service');
  });
  test('waits for disconnect, but no longer than 10 seconds', async () => {
    const w = world(); w.connected(); await down(w); w.at(60_000); await w.watchdog.check();
    const stop = w.calls.findIndex(c => c.includes('stop')), start = w.calls.findIndex(c => c.includes('start'));
    expect(stop).toBeLessThan(start); expect(w.calls.slice(stop + 1, start).every(c => c.includes('status'))).toBe(true);
    expect(w.logs).toContainEqual(expect.objectContaining({ event: 'disconnect_timeout' }));
  });
  test('failed stop still starts; attempt is still rate limited', async () => {
    const w = world(); w.fail('stop'); await down(w); w.at(60_000); await w.watchdog.check();
    expect(starts(w)).toHaveLength(1); expect(w.alerts[0]).toContain('stop failed');
    w.at(90_000); await w.watchdog.check(); expect(w.state.restarts).toEqual([60_000]);
  });
  test('5-minute backoff, three in 30 minutes then latched until recovery', async () => {
    const w = world(); await down(w);
    for (const t of [60_000, 359_999, 360_000, 660_000, 690_000, 3_000_000]) { w.at(t); await w.watchdog.check(); }
    expect(starts(w)).toHaveLength(3); expect(w.state.gaveUp).toBe(true); expect(w.alerts.at(-1)).toContain('BLOCKED');
    w.up(); await w.watchdog.check(); expect(w.state.gaveUp).toBe(false); expect(w.state.restarts).toEqual([]);
  });
  test('state survives a process restart and retains the restart budget', async () => {
    const w = world(); await down(w); w.at(60_000); await w.watchdog.check();
    const state = JSON.parse(JSON.stringify(w.state));
    const replacement = new Watchdog(state, { run: async () => { throw new Error('no budget'); }, now: () => 90_000,
      sleep: async () => {}, log: async () => {}, save: async () => {}, alert: async () => {} });
    // Probe errors count as transport failures; persisted budget prevents another action.
    await replacement.check(); expect(state.restarts).toEqual([60_000]);
  });
});

test('no stop before the restart reservation is durably saved (forced save failure)', async () => {
  const state = initialState(); state.downSince = 0;
  const calls: string[][] = [];
  const watchdog = new Watchdog(state, {
    now: () => 60_000, sleep: async () => {}, log: async () => {}, alert: async () => {},
    save: async s => { if (s.restarts.length) throw new Error('disk failed'); },
    run: async argv => {
      calls.push(argv);
      if (argv.includes('--json')) return { code: 0, stdout: '{"BackendState":"Running","Self":{"KeyExpiry":null},"Peer":{"hub":{"HostName":"hub.example.invalid","Online":true}}}' };
      if (argv.includes('list')) return { code: 0, stdout: '* (Connected) NEW-ID "Tailscale" [VPN:io.tailscale.ipn.macsys]' };
      return { code: 1, stdout: '' };
    },
  });
  await expect(watchdog.check()).rejects.toThrow('disk failed');
  expect(calls.some(c => c.includes('stop') || c.includes('start'))).toBe(false);
});

test('invalid status and ambiguous services fail closed; a failed start alerts', async () => {
  for (const mode of ['invalid-status', 'ambiguous', 'start-failed']) {
    const state = initialState(); state.downSince = 0;
    const calls: string[][] = [], alerts: string[] = [];
    const watchdog = new Watchdog(state, { now: () => 60_000, sleep: async () => {}, log: async () => {}, save: async () => {},
      alert: async s => { alerts.push(s); }, run: async argv => {
        calls.push(argv);
        if (argv.includes('--json')) return { code: 0, stdout: mode === 'invalid-status' ? '{}' : '{"BackendState":"Running","Self":{},"Peer":{"hub":{"HostName":"hub.example.invalid","Online":true}}}' };
        if (argv.includes('list')) return { code: 0, stdout: '* (Connected) NEW-ID "Tailscale" [VPN:io.tailscale.ipn.macsys]\n'.repeat(mode === 'ambiguous' ? 2 : 1) };
        if (argv.includes('status')) return { code: 0, stdout: 'Disconnected' };
        return { code: argv.includes('stop') ? 0 : 1, stdout: '' };
      } });
    await watchdog.check(); expect(alerts[0]).toContain('BLOCKED');
    expect(calls.filter(c => c.includes('start'))).toHaveLength(mode === 'start-failed' ? 1 : 0);
  }
});

test('a hanging status command cannot extend the ten-second disconnect deadline', async () => {
  const state = initialState(); state.downSince = 0;
  let time = 60_000;
  const statusTimeouts: number[] = [];
  const watchdog = new Watchdog(state, { now: () => time, sleep: async ms => { time += ms; },
    log: async () => {}, save: async () => {}, alert: async () => {}, run: async (argv, timeout) => {
      if (argv.includes('--json')) return { code: 0, stdout: '{"BackendState":"Running","Self":{},"Peer":{"hub":{"HostName":"hub.example.invalid","Online":true}}}' };
      if (argv.includes('list')) return { code: 0, stdout: '* (Connected) X-Y "Tailscale" [VPN:io.tailscale.ipn.macsys]' };
      if (argv.includes('status')) { statusTimeouts.push(timeout!); time += timeout!; return { code: 137, stdout: '' }; }
      return { code: argv.includes('stop') || argv.includes('start') ? 0 : 1, stdout: '' };
    } });
  await watchdog.check(); expect(statusTimeouts).toEqual([10_000]); expect(time).toBe(70_000);
});

test('start is attempted even when the disconnect wait throws', async () => {
  const state = initialState(); state.downSince = 0;
  const calls: string[][] = [];
  const watchdog = new Watchdog(state, { now: () => 60_000,
    sleep: async () => { throw new Error('wait failed'); },
    log: async () => {}, save: async () => {}, alert: async () => {}, run: async argv => {
      calls.push(argv);
      if (argv.includes('--json')) return { code: 0, stdout: '{"BackendState":"Running","Self":{},"Peer":{"hub":{"HostName":"hub.example.invalid","Online":true}}}' };
      if (argv.includes('list')) return { code: 0, stdout: '* (Connected) X-Y "Tailscale" [VPN:io.tailscale.ipn.macsys]' };
      return { code: argv.includes('stop') || argv.includes('start') ? 0 : 1, stdout: '' };
    } });
  await expect(watchdog.check()).rejects.toThrow('wait failed');
  expect(calls.at(-1)).toEqual(['/usr/sbin/scutil', '--nc', 'start', 'X-Y']);
});

test('offline alert remains once per outage across unknown peer status and process restarts', async () => {
  const w = world(); const offline = { hub: { HostName: 'hub.example.invalid', Online: false } };
  w.peers(offline); await down(w); w.at(60_000); await w.watchdog.check();
  w.peers({}); await w.watchdog.check(); w.peers(offline); await w.watchdog.check();
  expect(w.alerts).toHaveLength(1);
  const state = JSON.parse(JSON.stringify(w.state));
  const alerts: string[] = [];
  await new Watchdog(state, { now: () => 90_000, sleep: async () => {}, log: async () => {}, save: async () => {},
    alert: async s => { alerts.push(s); }, run: async argv => argv.includes('--json')
      ? { code: 0, stdout: JSON.stringify({ BackendState: 'Running', Self: {}, Peer: offline }) }
      : { code: 1, stdout: '' } }).check();
  expect(alerts).toEqual([]);
});
