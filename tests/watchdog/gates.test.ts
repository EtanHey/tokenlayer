import { expect, test } from 'bun:test';
import { Watchdog, initialState, type Result } from '../../src/watchdog/m4-hub';

const epoch = 1_000_000;
async function world() {
  let time = -180_000, hub = true, internet = true, route = true, wake = -600_000;
  let beforeRestart: (() => void) | undefined;
  let address = '192.0.2.10', iface = 'en0', status = 'online', seen: string | undefined = '0001-01-01T00:00:00Z', backend = 'Running', selfOnline = true;
  const calls: { argv: string[]; timeout?: number }[] = [], logs: Record<string, unknown>[] = [];
  const state = initialState();
  const effects = {
    now: () => epoch + time, sleep: async (ms: number) => { time += ms; }, save: async () => {},
    log: async (row: Record<string, unknown>) => { logs.push(row); }, alert: async () => {},
    run: async (argv: string[], timeout?: number): Promise<Result> => {
      calls.push({ argv, timeout });
      if (argv[0] === '/sbin/route') return { code: route ? 0 : 1, stdout: `interface: ${iface}\n` };
      if (argv[0] === '/usr/sbin/ipconfig') return { code: 0, stdout: address };
      if (argv[0] === '/usr/sbin/sysctl') return { code: 0, stdout: `{ sec = ${(epoch + wake) / 1000}, usec = 0 }` };
      if (argv.includes('--head')) return { code: internet ? 0 : 6, stdout: internet ? '200' : '000' };
      if (argv[0] === '/usr/bin/curl') return { code: hub ? 0 : 6, stdout: hub ? '401' : '000' };
      if (argv.includes('ping')) return { code: hub ? 0 : 1, stdout: '' };
      if (argv.includes('--json')) return { code: status === 'unavailable' ? 1 : 0,
        stdout: JSON.stringify({ BackendState: backend, Self: { Online: selfOnline }, Peer: status === 'unknown' ? {} : {
          hub: { HostName: 'hub.example.invalid', Online: status !== 'offline',
            LastSeen: seen, LastHandshake: new Date(epoch + time).toISOString().replace('Z', '+00:00') },
        } }) };
      if (argv.includes('list')) { beforeRestart?.(); return { code: 0, stdout: '* (Connected) TEST-ID "Tailscale" [VPN:io.tailscale.ipn.macsys]' }; }
      if (argv.includes('status')) return { code: 0, stdout: 'Disconnected' };
      if (argv.includes('stop') || argv.includes('start')) return { code: 0, stdout: '' };
      throw new Error(`unexpected command: ${argv.join(' ')}`);
    },
  };
  let watchdog = new Watchdog(state, effects);
  await watchdog.check(); hub = false; time = 0; calls.length = 0; logs.length = 0;
  return { state, calls, logs, reboot: () => { watchdog = new Watchdog(state, effects); }, hubUp: () => { hub = true; }, beforeRestart: (fn: () => void) => { beforeRestart = fn; }, check: async (t: number) => { time = t; await watchdog.check(); },
    internet: (v: boolean) => { internet = v; }, route: (v: boolean) => { route = v; },
    wake: (t: number) => { wake = t; }, network: (ip: string, dev = iface) => { address = ip; iface = dev; },
    backend: (v: string) => { backend = v; }, selfOnline: (v: boolean) => { selfOnline = v; }, status: (v: string) => { status = v; }, seen: (v: string | undefined) => { seen = v; },
    restarts: () => calls.filter(c => c.argv.includes('start')).length };
}

test('gate 1: offline time never contributes to the outage clock', async () => {
  for (const mode of ['internet', 'route'] as const) {
    const w = await world(); w[mode](false);
    for (const t of [0, 60_000, 300_000]) await w.check(t);
    expect(w.restarts()).toBe(0); expect(w.state.downSince).toBeNull();
    w[mode](true); await w.check(310_000); await w.check(369_999);
    expect(w.restarts()).toBe(0); await w.check(550_000); await w.check(610_000);
    expect(w.restarts()).toBe(1);
    const head = w.calls.find(c => c.argv.includes('--head'));
    expect(head?.timeout).toBeLessThanOrEqual(5_000);
    expect(head?.argv.join(' ')).toContain('https://');
  }
});
test('gate 2: wake and interface/address changes each get three minutes then a new outage clock', async () => {
  for (const change of ['wake', 'address', 'interface'] as const) {
    const w = await world(); await w.check(0);
    if (change === 'wake') w.wake(30_000);
    else w.network(change === 'address' ? '192.0.2.20' : '192.0.2.10', change === 'interface' ? 'en1' : 'en0');
    for (const t of [30_000, 60_000, 180_000, 209_999, 210_000, 269_999]) await w.check(t);
    expect(w.restarts()).toBe(0); await w.check(270_000); expect(w.restarts()).toBe(1);
  }
});
for (const status of ['unavailable', 'unknown', 'offline']) test(`gate 3: ${status} requires 60 seconds of fresh online observations`, async () => {
  const w = await world(); await w.check(0); w.status(status); await w.check(60_000);
  w.status('online'); await w.check(90_000); await w.check(149_999);
  expect(w.restarts()).toBe(0); await w.check(150_000); expect(w.restarts()).toBe(1);
});
test('gate 3: Online wins over missing, zero, invalid, future and old LastSeen', async () => {
  for (const seen of [undefined, '', '0001-01-01T00:00:00Z', 'invalid', new Date(epoch + 600_000).toISOString(), new Date(epoch - 300_001).toISOString()]) {
    const w = await world(); w.seen(seen);
    await w.check(0); await w.check(60_000);
    expect(w.restarts()).toBe(1);
  }
});
for (const mode of ['backend', 'selfOnline'] as const) test(`gate 3: ${mode} must qualify for 60 seconds`, async () => {
  const w = await world(); await w.check(0);
  if (mode === 'backend') w.backend('Starting'); else w.selfOnline(false);
  await w.check(60_000);
  w.backend('Running'); w.selfOnline(true);
  await w.check(90_000); await w.check(149_999); expect(w.restarts()).toBe(0);
  await w.check(150_000); expect(w.restarts()).toBe(1);
});
test('healthy ticks track network changes with no public probes or offline/grace logs', async () => {
  const w = await world(); w.hubUp(); w.internet(false);
  for (let t = 0; t < 300_000; t += 30_000) {
    w.route(t !== 270_000); w.wake(t); w.network(`192.0.2.${10 + t / 30_000}`); await w.check(t);
  }
  expect(w.calls.filter(c => c.argv.includes('--head'))).toHaveLength(0);
  expect(w.logs.filter(row => ['offline', 'wake_network_grace'].includes(String(row.event)))).toHaveLength(0);
  expect(w.calls.filter(c => c.argv[0] === '/sbin/route')).toHaveLength(10);
});
test('gate 2 alone: home-network dark wake with working internet stays in grace', async () => {
  const w = await world(); w.wake(0);
  for (const t of [0, 30_000, 60_000, 120_000, 170_000]) await w.check(t);
  expect(w.restarts()).toBe(0);
  expect(w.logs.some(row => row.event === 'wake_network_grace')).toBe(true);
  expect(w.logs.some(row => row.event === 'offline')).toBe(false);
});
test('incident replay: sleep, offline dark wake, unknown peer, lid open on a new network gives zero restarts through arrival then one for a persistent wedge', async () => {
  const w = await world(); w.internet(false); w.route(false); w.wake(0);
  for (const t of [0, 180_000, 600_000, 1_200_000]) await w.check(t);
  w.internet(true); w.route(true); w.wake(1_650_000); w.network('198.51.100.10'); w.status('unknown');
  await w.check(1_662_000); w.status('online'); await w.check(1_692_000);
  expect(w.restarts()).toBe(0);
  await w.check(1_842_000); await w.check(1_901_999); expect(w.restarts()).toBe(0);
  await w.check(1_902_000); await w.check(1_932_000); expect(w.restarts()).toBe(1);
});
test('gate 4: established network, internet and real zero-LastSeen online peer still restart a wedged tunnel once', async () => {
  const w = await world(); await w.check(0); await w.check(59_999); expect(w.restarts()).toBe(0);
  await w.check(60_000); expect(w.restarts()).toBe(1);
});

test('loss of internet during service lookup prevents stop and restarts the outage clock', async () => {
  const w = await world(); await w.check(0);
  w.beforeRestart(() => w.internet(false)); await w.check(60_000);
  expect(w.restarts()).toBe(0); expect(w.calls.some(c => c.argv.includes('stop'))).toBe(false);
  expect(w.state.downSince).toBeNull();
});
test('probe recovery clears the give-up latch even after offline cleared the outage clock', async () => {
  const w = await world(); w.state.gaveUp = true; w.state.restarts = [epoch - 60_000];
  w.internet(false); await w.check(0); expect(w.state.downSince).toBeNull();
  // An HTTP or TSMP success clears the latch independently of the eligible outage clock.
  w.status('online');
  w.hubUp(); await w.check(30_000);
  expect(w.state.gaveUp).toBe(false); expect(w.state.restarts).toEqual([]);
});

test('startup cannot inherit a persisted outage or peer qualification', async () => {
  const w = await world(); w.state.downSince = epoch - 600_000; w.reboot();
  for (const t of [0, 60_000, 179_999, 180_000, 239_999]) await w.check(t);
  expect(w.restarts()).toBe(0); await w.check(240_000); expect(w.restarts()).toBe(1);
});
test('unavailable address or wake information fails closed', async () => {
  for (const mode of ['address', 'wake']) {
    const w = await world();
    if (mode === 'address') w.network(''); else w.wake(NaN);
    for (const t of [0, 60_000, 300_000]) await w.check(t);
    expect(w.restarts()).toBe(0); expect(w.state.downSince).toBeNull();
  }
});
