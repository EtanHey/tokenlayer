import { CLAUDE_LOOKBACK, predictClaude } from '../forecast/claude-prediction';

const HOUR = 3_600_000;
type Inputs = Parameters<typeof predictClaude>;
type Point = {t: number; v: number};

export function dashboardPrediction(accounts: Inputs[0], routing: Inputs[1], now: number, historyLoaded: boolean) {
  const prediction = predictClaude(accounts, routing, now);
  const { accounts: estimates, dispatch, basis, until, pool_empty_at } = prediction;
  const routed = basis === 'routed';
  const rough = (points: Point[] | null, empty_at: string | null, reset?: number | null, gain?: number) => ({
    method: 'shared-pace', basis, points, empty_at, lookback_hours: CLAUDE_LOOKBACK,
    reset: reset ?? null, gain: gain ?? null,
  });
  const forecasts = accounts.map((a, i) => {
    const estimate = estimates[i]!;
    const route = dispatch?.routes[a.id];
    const end = Math.min(until, a.reset ?? until, estimate.empty_at ? Date.parse(estimate.empty_at) : until);
    const own = a.enabled && a.used !== null && estimate.rate !== null ? [
      {t: now, v: a.used}, {t: end, v: Math.min(100, a.used + estimate.rate * (end - now) / HOUR)},
    ] : null;
    return { ...estimate, ...rough(routed ? route?.pts ?? null : own, estimate.empty_at, a.reset,
      route?.resets[0]?.gain ?? (own && end === a.reset ? own[1]!.v : undefined)) };
  });
  const firstReset = Math.min(...accounts.filter(a => a.enabled).map(a => a.reset ?? Infinity));
  const end = Math.min(firstReset, until);
  const levels = accounts.every(a => a.used !== null);
  const rates = estimates.some((a, i) => accounts[i]!.enabled && a.rate !== null);
  const independent = !routed && levels && rates ? [now, ...forecasts.flatMap(a => {
    const cap = a.empty_at ? Date.parse(a.empty_at) : Infinity;
    return cap > now && cap < end ? [cap] : [];
  }), end].sort((a, b) => a - b).map(t => ({
    t, v: accounts.reduce((sum, a, i) => sum + Math.min(100,
      a.used! + (a.enabled ? estimates[i]!.rate ?? 0 : 0) * (t - now) / HOUR), 0),
  })) : null;
  const stranded = accounts.reduce((sum, a) => sum + (a.enabled ? 0 : a.used ?? 0), 0);
  const points = routed ? dispatch?.points.map(p => ({t: p.t, v: p.v + stranded})) ?? null : independent;
  const gain = dispatch ? Object.values(dispatch.routes).flatMap(r => r.resets).filter(r => r.t === firstReset)
    .reduce((sum, refilled) => sum + refilled.gain, 0)
    : independent?.at(-1) && end === firstReset
      ? accounts.reduce((sum, a, i) => sum + (a.reset === firstReset && a.enabled
        ? Math.min(100, a.used! + (estimates[i]!.rate ?? 0) * (end - now) / HOUR) : 0), 0) : undefined;
  const missingReset = accounts.some(a => a.enabled && a.reset === null);
  const missingPace = forecasts.some((a, i) => accounts[i]!.enabled && a.rate === null);
  const reason = points ? routed ? (missingReset ? 'Fill-first in hub order. Some reset times are unknown.' : 'Fill-first in hub order.')
    : 'Estimated separately for each account. A pooled date needs confirmed fill-first routing.' + (missingPace ? ' The estimate holds accounts with unknown pace at their last reading.' : '')
    : accounts.some(a => a.enabled && a.used === null) ? 'Current quota is unknown for an eligible account'
    : !historyLoaded ? 'Recent readings did not load'
    : 'Pool demand is unknown because there are too few recent readings in the same reset cycle';
  return { ...rough(points, pool_empty_at, Number.isFinite(firstReset) ? firstReset : null, gain),
    pool_empty_at, reason, accounts: forecasts };
}
