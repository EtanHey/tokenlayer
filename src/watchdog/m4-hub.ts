/** M4-only recovery policy. Every external command and clock is injected. */
export interface Result { code: number; stdout: string }
export interface State {
  version: 1; downSince: number | null; restarts: number[]; lastRestart: number | null;
  gaveUp: boolean; alerted: string | null; probes: string | null;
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
        this.state.downSince = null; this.state.gaveUp = false; this.state.alerted = null; this.state.restarts = [];
      }
      await this.fx.save(this.state); return;
    }
    if (this.state.downSince === null) { this.state.downSince = now; await this.record('outage_started'); }
    await this.fx.save(this.state);
    if (now - this.state.downSince < 60_000) return;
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
    } catch { await this.blocked('Tailscale status unavailable or invalid; no restart attempted'); return; }
    const list = await this.run([SCUTIL, '--nc', 'list']);
    const ids = list.stdout.split('\n').filter(line => line.includes('io.tailscale.ipn.macsys'))
      .map(line => line.match(/^\s*\*?\s*\([^)]*\)\s+([A-Za-z0-9-]+)\s/ )?.[1]).filter((id): id is string => !!id);
    if (list.code !== 0 || ids.length !== 1) { await this.blocked('Tailscale VPN service id missing or ambiguous'); return; }
    const id = ids[0]!;
    // Durable reservation precedes stop: a crash cannot silently reset the restart budget.
    this.state.lastRestart = this.fx.now(); this.state.restarts.push(this.state.lastRestart);
    await this.fx.save(this.state); await this.record('restart', { serviceId: id });
    const stop = await this.run([SCUTIL, '--nc', 'stop', id]);
    if (stop.code !== 0) { await this.blocked('VPN stop failed'); return; }
    const deadline = this.fx.now() + 10_000;
    while (true) {
      const result = await this.run([SCUTIL, '--nc', 'status', id], Math.max(1, deadline - this.fx.now()));
      if (result.code === 0 && result.stdout.split('\n')[0]?.trim() === 'Disconnected') break;
      if (this.fx.now() >= deadline) { await this.record('disconnect_timeout'); break; }
      await this.fx.sleep(Math.min(1000, deadline - this.fx.now()));
    }
    const start = await this.run([SCUTIL, '--nc', 'start', id]);
    await this.record('start', { ok: start.code === 0 });
    if (start.code !== 0) await this.blocked('VPN start failed');
  }
}
