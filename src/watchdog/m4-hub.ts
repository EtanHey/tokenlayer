/** M4-only recovery policy. Every external command and clock is injected. */
export interface Result { code: number; stdout: string }
export interface State {
  version: 1; downSince: number | null; restarts: number[]; lastRestart: number | null;
  hubOfflineAlerted?: boolean; gaveUp: boolean; alerted: string | null; probes: string | null;
}
export const initialState = (): State => ({ version: 1, downSince: null, restarts: [], lastRestart: null,
  gaveUp: false, alerted: null, probes: null });
export interface Effects {
  run(argv: string[], timeoutMs?: number): Promise<Result>; now(): number; sleep(ms: number): Promise<void>;
  log(row: Record<string, unknown>): Promise<void>; save(state: State): Promise<void>; alert(message: string): Promise<void>;
}
export interface Target { url: string; peer: string }
export const TAILSCALE = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
const SCUTIL = '/usr/sbin/scutil';
export class Watchdog {
  // Qualification is deliberately process-local: a new daemon must observe a fresh grace period.
  private network: string | null = null;
  private wake: number | null = null;
  private graceUntil = 0;
  private onlineSince: number | null = null;
  private async environmentReady(): Promise<boolean> {
    const [route, wake] = await Promise.all([
      this.run(['/sbin/route', '-n', 'get', 'default'], 3000),
      this.run(['/usr/sbin/sysctl', '-n', 'kern.waketime'], 3000),
    ]);
    const iface = route.code === 0 ? route.stdout.match(/interface:\s*([A-Za-z0-9]+)\b/)?.[1] : undefined;
    const seconds = wake.code === 0 ? wake.stdout.match(/\bsec\s*=\s*(\d+)/)?.[1] : undefined;
    const wakeAt = seconds === undefined ? NaN : Number(seconds) * 1000;
    const address = iface ? await this.run(['/usr/sbin/ipconfig', 'getifaddr', iface], 3000) : null;
    const ip = address?.code === 0 ? address.stdout.trim() : '';
    const now = this.fx.now();
    if (!iface || !ip || !Number.isFinite(wakeAt) || wakeAt > now) {
      this.network = null; this.onlineSince = null;
      await this.record('offline', { reason: 'route_address_or_wake_unavailable' }); return false;
    }
    const network = `${iface}/${ip}`;
    if (network !== this.network || wakeAt !== this.wake) {
      this.graceUntil = Math.max(now + 180_000, wakeAt + 180_000);
      this.network = network; this.wake = wakeAt; this.onlineSince = null;
    }
    const internet = await this.run(['/usr/bin/curl', '--head', '--max-time', '3', '--silent',
      '--output', '/dev/null', '--write-out', '%{http_code}', 'https://www.apple.com/'], 5000);
    if (internet.code !== 0 || !/^[1-9]\d\d$/.test(internet.stdout.trim())) {
      this.onlineSince = null;
      await this.record('offline', { reason: 'public_https_unreachable' }); return false;
    }
    if (this.fx.now() < this.graceUntil) {
      this.onlineSince = null;
      await this.record('wake_network_grace', { until: this.graceUntil }); return false;
    }
    return true;
  }
  constructor(readonly state: State, private readonly fx: Effects, private readonly tailscale = TAILSCALE,
    private readonly target: Target = { url: 'https://hub.example.invalid:8317/v1/models', peer: 'hub.example.invalid' }) {}
  private async record(event: string, fields: Record<string, unknown> = {}) {
    await this.fx.log({ at: new Date(this.fx.now()).toISOString(), event, ...fields });
  }
  private async run(argv: string[], timeoutMs?: number): Promise<Result> {
    try { return await this.fx.run(argv, timeoutMs); } catch { return { code: -1, stdout: '' }; }
  }
  private async blocked(reason: string) {
    if (this.state.alerted === reason) return;
    await this.record('blocked', { reason });
    await this.fx.alert(`BLOCKED M4 hub watchdog: ${reason}`);
    this.state.alerted = reason;
    await this.fx.save(this.state);
  }
  async check(): Promise<void> {
    const [http, ping] = await Promise.all([
      this.run(['/usr/bin/curl', '-m', '5', '-s', '-o', '/dev/null', '-w', '%{http_code}',
        this.target.url]),
      this.run([this.tailscale, 'ping', '--tsmp', '-c', '1', '--timeout', '3s', this.target.peer]),
    ]);
    const httpUp = http.code === 0 && /^[1-9]\d\d$/.test(http.stdout.trim());
    const pingUp = ping.code === 0;
    const environmentReady = await this.environmentReady();
    let now = this.fx.now();
    const probes = `${httpUp}/${pingUp}`;
    if (this.state.probes !== probes) {
      await this.record('probes', { httpUp, pingUp, httpCode: /^\d{3}$/.test(http.stdout.trim()) ? http.stdout.trim() : null });
      this.state.probes = probes;
    }
    if (httpUp || pingUp) {
      this.onlineSince = null;
      if (this.state.downSince !== null) {
        await this.record('recovered', { outageMs: now - this.state.downSince,
          restartRecoveryMs: this.state.lastRestart === null || this.state.lastRestart < this.state.downSince ? null : now - this.state.lastRestart });
      }
      this.state.hubOfflineAlerted = false; this.state.downSince = null; this.state.gaveUp = false; this.state.alerted = null; this.state.restarts = [];
      await this.fx.save(this.state); return;
    }
    if (!environmentReady) {
      this.state.downSince = null; this.onlineSince = null; await this.fx.save(this.state); return;
    }
    if (this.state.downSince === null) { this.state.downSince = now; await this.record('outage_started'); }
    await this.fx.save(this.state);
    let qualifiedLastSeen = NaN;
    const status = await this.run([this.tailscale, 'status', '--json']);
    now = this.fx.now();
    try {
      if (status.code !== 0) throw new Error();
      const parsed = JSON.parse(status.stdout);
      if (typeof parsed.BackendState !== 'string') throw new Error();
      if (parsed.BackendState === 'NeedsLogin') { this.onlineSince = null; await this.blocked('Tailscale NeedsLogin; re-login requires Etan'); return; }
      if (!parsed.Self || typeof parsed.Self !== 'object') throw new Error();
      const expiry = parsed.Self.KeyExpiry;
      if (expiry != null && (typeof expiry !== 'string' || !Number.isFinite(Date.parse(expiry)))) throw new Error();
      if (parsed.Self.Expired === true || (expiry != null && Date.parse(expiry) <= now)) {
        this.onlineSince = null; await this.blocked('Tailscale key expired; re-login requires Etan'); return;
      }
      const normalize = (name: unknown) => typeof name === 'string' ? name.toLowerCase().replace(/\.$/, '') : '';
      const peer = Object.values(parsed.Peer ?? {}).find((entry: any) => entry &&
        [entry.DNSName, entry.HostName].some(name => normalize(name) === normalize(this.target.peer))) as
        { Online?: boolean; LastSeen?: string } | undefined;
      // Require an actual recent timestamp; missing/zero/invalid/future LastSeen cannot qualify.
      const lastSeen = typeof peer?.LastSeen === 'string' && !peer.LastSeen.startsWith('0001-01-01')
        ? Date.parse(peer.LastSeen) : NaN;
      const offline = peer?.Online === false || (Number.isFinite(lastSeen) && now - lastSeen > 300_000);
      if (offline || peer?.Online !== true || !Number.isFinite(lastSeen) || lastSeen > now) {
        this.onlineSince = null;
        const reason = offline ? 'hub_peer_offline' : 'hub_peer_unknown';
        if (this.state.alerted !== reason) {
          await this.record(reason);
          if (offline && !this.state.hubOfflineAlerted) {
            await this.fx.alert('hub host offline per Tailscale; not restarting the M4 VPN');
            this.state.hubOfflineAlerted = true;
          }
          this.state.alerted = reason; await this.fx.save(this.state);
        }
        return;
      }
      qualifiedLastSeen = lastSeen;
    } catch { this.onlineSince = null; await this.blocked('Tailscale status unavailable or invalid; no restart attempted'); return; }
    this.onlineSince ??= now;
    if (now - this.state.downSince < 60_000 || now - this.onlineSince < 60_000) return;
    if (this.state.gaveUp) { await this.blocked('three restarts in 30 minutes without recovery; restarting suspended until recovery'); return; }
    this.state.restarts = this.state.restarts.filter(t => now - t <= 30 * 60_000);
    if (this.state.restarts.length >= 3) {
      this.state.gaveUp = true; await this.fx.save(this.state);
      await this.blocked('three restarts in 30 minutes without recovery; restarting suspended until recovery'); return;
    }
    // Keep the last attempt across recoveries too: at most one restart per five minutes.
    if (this.state.lastRestart !== null && now - this.state.lastRestart < 300_000) {
      await this.record('backoff', { lastRestart: this.state.lastRestart }); return;
    }

    const list = await this.run([SCUTIL, '--nc', 'list']);
    const ids = list.stdout.split('\n').filter(line => line.includes('io.tailscale.ipn.macsys'))
      .map(line => line.match(/^\s*\*?\s*\([^)]*\)\s+([A-Za-z0-9-]+)\s/ )?.[1]).filter((id): id is string => !!id);
    if (list.code !== 0 || ids.length !== 1) { await this.blocked('Tailscale VPN service id missing or ambiguous'); return; }
    // Refresh the environment after status/service lookup, which can cross a network change.
    if (!await this.environmentReady()) {
      this.state.downSince = null; this.onlineSince = null; await this.fx.save(this.state); return;
    }
    if (this.fx.now() - qualifiedLastSeen > 300_000 || qualifiedLastSeen > this.fx.now()) {
      this.onlineSince = null; return;
    }
    const id = ids[0]!;
    // Durable reservation precedes stop: a crash cannot silently reset the restart budget.
    this.state.lastRestart = this.fx.now(); this.state.restarts.push(this.state.lastRestart);
    await this.fx.save(this.state); await this.record('restart', { serviceId: id });
    const stop = await this.run([SCUTIL, '--nc', 'stop', id]);
    try {
      const deadline = this.fx.now() + 10_000;
      while (true) {
        const result = await this.run([SCUTIL, '--nc', 'status', id], Math.max(1, deadline - this.fx.now()));
        if (result.code === 0 && result.stdout.split('\n')[0]?.trim() === 'Disconnected') break;
        if (this.fx.now() >= deadline) { await this.record('disconnect_timeout'); break; }
        await this.fx.sleep(Math.min(1000, deadline - this.fx.now()));
      }
    } finally {
      // Even a failed stop or disconnect wait must not leave the VPN switched off.
      const start = await this.run([SCUTIL, '--nc', 'start', id]);
      await this.record('start', { ok: start.code === 0, stopOk: stop.code === 0 });
      if (stop.code !== 0 || start.code !== 0) {
        await this.blocked([stop.code !== 0 ? 'VPN stop failed' : '', start.code !== 0 ? 'VPN start failed' : '']
          .filter(Boolean).join('; '));
      }
    }
  }
}
