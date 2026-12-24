// hub_refuses_with_room: Claude account and model pairs the hub holds in a quota cooldown although the account has room.
// After an early reset the hub keeps refusing until the old reset time, unless the switch daemon (src/fable/recovery.ts)
// clears it. A dead or wrong daemon is what this row is for, so it never reads the daemon's state: only the hub's own
// credential list, and one live usage read for each account that holds a lasting quota cooldown.
import type { Hub } from '../src/fable/io';
import { requestUsage, usageMeters } from '../src/fable/recovery';
import type { Measured } from './live-schedule';

/** A cooldown that ends sooner frees itself before anyone could act on the row. */
export const ENDS_SOON_MS = 10 * 60_000;
/** The provider reports whole percents; 99% is also where the switch calls a limit spent. */
const FULL = 0.99;
const ACCOUNT = 'the whole account';

const slug = (text: string) => `-${text.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-`;

/** Is any limit that applies to this model used up? Throws when the reading cannot say. */
function full(body: Record<string, unknown>, held: string, now: number) {
  const { meters, week, five } = usageMeters(body, now);
  if (!week || (body.five_hour != null && !five)) throw Error('usage unreadable');
  if (week.utilization >= FULL || (five && five.reset > now && five.utilization >= FULL)) return true;
  return (meters ?? []).filter(m => m.utilization >= FULL).some(m => {
    if (m.kind !== 'weekly_scoped') return true;
    if (!m.model) throw Error('a full limit names no model');
    return slug(held).includes(slug(m.model));
  });
}

export async function readHubRefusals(hub: Pick<Hub, 'observations' | 'request'>, clock = Date.now): Promise<Measured | { skip: string }> {
  const accounts = (await hub.observations()).filter(c => !c.disabled);
  const held: string[] = [];
  let unreadable = 0, read = 0;
  for (const c of accounts) {
    try {
      if (!Array.isArray(c.cooldowns)) throw Error('cooldowns unreadable');
      const pairs = new Set<string>();
      for (const x of c.cooldowns.filter(x => x.reason === 'quota')) {
        const until = Date.parse(x.retry_at ?? '');
        if (!Number.isFinite(until) || (x.scope !== 'credential' && !(x.scope === 'model' && x.model_key))) throw Error('cooldown unreadable');
        if (until - clock() > ENDS_SOON_MS) pairs.add(x.scope === 'model' ? x.model_key! : ACCOUNT);
      }
      if (!pairs.size) continue;
      if (!c.auth_index) throw Error('account unreadable');
      read++;
      const body = await requestUsage(hub, c.auth_index), now = clock();
      held.push(...[...pairs].filter(pair => !full(body, pair, now)));
    } catch { unreadable++; }
  }
  // A proven refusal stands whatever else could not be read; without one, an unread account is not a zero.
  if (!held.length && unreadable) return { skip: `cooldown or usage unreadable for ${unreadable} of ${accounts.length} accounts` };
  const say = held.length
    ? `the hub refuses ${held.length} account and model pair${held.length > 1 ? 's' : ''} that ha${held.length > 1 ? 've' : 's'} room (${[...new Set(held)].join(', ')}); the switch daemon should have cleared ${held.length > 1 ? 'them' : 'it'} within about a minute and a half`
    : `no quota cooldown on an account with room (${read} account${read === 1 ? '' : 's'} with a lasting cooldown)`;
  return { value: held.length, threshold: 0, say };
}
