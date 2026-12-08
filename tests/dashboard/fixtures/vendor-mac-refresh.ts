import { vendorCollector } from '../../../src/dashboard/vendor-history';
import { readVendorSnapshot } from '../../../src/dashboard/vendors';
import { envelope } from '../../../src/usage/vendor-transfer';

const minute = 60_000;

export function matchedCodexRefresh(start: number) {
  const at = (minutes: number) => start + minutes * minute;
  const iso = (ms: number) => new Date(ms).toISOString();
  const m1Handle = 'b'.repeat(32), m4Handle = 'a'.repeat(32);
  const reading = (pct: number, observedAt: number, handle: string) => ({
    pct, observed_at: iso(observedAt), resets_at: iso(at(3 * 24 * 60)),
    window: '7d', stale: false, account_handle: handle,
  });
  const m4First = reading(20, at(0), m4Handle);
  const m1First = reading(19, at(-1), m1Handle);
  const m1Second = reading(21, at(1), m1Handle);
  const m4Second = reading(22, at(2), m4Handle);
  const ticks = [
    { name: 'fresh M4 newer', now: at(0), m4: m4First, m1: m1First },
    { name: 'fresh M1 newer', now: at(1), m4: m4First, m1: m1Second },
    { name: 'fresh M4 newer again', now: at(2), m4: m4Second, m1: m1Second },
    { name: 'fresh M1 newer again', now: at(3), m4: m4Second, m1: reading(23, at(3), m1Handle) },
    { name: 'M4 stale', now: at(13), m4: m4Second, m1: reading(24, at(13), m1Handle) },
    { name: 'M4 recovered', now: at(14), m4: reading(25, at(13.5), m4Handle), m1: reading(26, at(14), m1Handle) },
  ];
  let tick = ticks[0]!;
  const published: Awaited<ReturnType<typeof readVendorSnapshot>>[] = [];
  const collect = vendorCollector({ queryJSON: async <T>() => [] as T[], insert: async () => {} },
    () => {
      const transferredAt = Date.parse(tick.m4.observed_at);
      return readVendorSnapshot(async () => ({
        text: JSON.stringify(envelope({ codex: tick.m4 }, transferredAt)), mtimeMs: transferredAt,
      }), tick.now);
    }, () => tick.now, async () => null, {
      local: async () => ({ codex: { ...tick.m1, source: 't3-cache:codex', windows: [] } }),
      match: async (vendor, local, remote) => vendor === 'codex' && local === m1Handle && remote === m4Handle,
      publish: value => { published.push(value); },
    });
  return {
    ticks,
    async sample(next: typeof tick) {
      tick = next;
      await collect();
      const snapshot = published.pop();
      if (!snapshot || 'error' in snapshot) throw new Error(`No published snapshot for ${tick.name}`);
      return snapshot;
    },
  };
}
