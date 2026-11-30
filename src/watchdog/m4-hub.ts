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
    const pingUp = ping.code === 0, now = this.fx.now();
    const probes = `${httpUp}/${pingUp}`;
    if (this.state.probes !== probes) {
      await this.record('probes', { httpUp, pingUp, httpCode: /^\d{3}$/.test(http.stdout.trim()) ? http.stdout.trim() : null });
      this.state.probes = probes;
    }
    if (httpUp || pingUp) {
      if (this.state.downSince !== null) {
        await this.record('recovered', { outageMs: now - this.state.downSince,
          restartRecoveryMs: this.state.lastRestart === null || this.state.lastRestart < this.state.downSince ? null : now - this.state.lastRestart });
        this.state.hubOfflineAlerted = false; this.state.downSince = null; this.state.gaveUp = false; this.state.alerted = null; this.state.restarts = [];
      }
      await this.fx.save(this.state); return;
    }
    if (this.state.downSince === null) { this.state.downSince = now; await this.record('outage_started'); }
    await this.fx.save(this.state);
    if (now - this.state.downSince < 60_000) return;
    const status = await this.run([this.tailscale, 'status', '--json']);
    try {
      if (status.code !== 0) throw new Error();
      const parsed = JSON.parse(status.stdout);
      if (typeof parsed.BackendState !== 'string') throw new Error();
      if (parsed.BackendState === 'NeedsLogin') { await this.blocked('Tailscale NeedsLogin; re-login requires Etan'); return; }
      if (!parsed.Self || typeof parsed.Self !== 'object') throw new Error();
      const expiry = parsed.Self.KeyExpiry;
      if (expiry != null && (typeof expiry !== 'string' || !Number.isFinite(Date.parse(expiry)))) throw new Error();
      if (parsed.Self.Expired === true || (expiry != null && Date.parse(expiry) <= now)) {
        await this.blocked('Tailscale key expired; re-login requires Etan'); return;
      }
      const normalize = (name: unknown) => typeof name === 'string' ? name.toLowerCase().replace(/\.$/, '') : '';
      const peer = Object.values(parsed.Peer ?? {}).find((entry: any) => entry &&
        [entry.DNSName, entry.HostName].some(name => normalize(name) === normalize(this.target.peer))) as
        { Online?: boolean; LastSeen?: string } | undefined;
      // Missing/zero LastSeen is normal for a connected peer; a real timestamp older than five minutes is stale.
      const lastSeen = typeof peer?.LastSeen === 'string' && !peer.LastSeen.startsWith('0001-01-01')
        ? Date.parse(peer.LastSeen) : NaN;
      const offline = peer?.Online === false || (Number.isFinite(lastSeen) && now - lastSeen > 300_000);
      if (offline || peer?.Online !== true) {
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
    } catch { await this.blocked('Tailscale status unavailable or invalid; no restart attempted'); return; }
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
