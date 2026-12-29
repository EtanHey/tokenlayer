// hub_refuses_with_room: Claude account and model pairs the hub holds in a quota cooldown although the account has room.
// After an early reset the hub keeps refusing until the old reset time, unless the switch daemon (src/fable/recovery.ts)
// clears it. A dead or wrong daemon is what this row is for, so it never reads the daemon's state: only the hub's own
// credential list, and one live usage read for each account that holds a lasting quota cooldown.
import type { Hub } from '../src/fable/io';
import { idleReading, requestUsage, usageMeters } from '../src/fable/recovery';
import { isOff } from '../src/lib/account-off';
import type { Measured } from './live-schedule';

/** A cooldown that ends sooner frees itself before anyone could act on the row. */
export const ENDS_SOON_MS = 10 * 60_000;
/** The provider reports whole percents; 99% is also where the switch calls a limit spent. */
const FULL = 0.99;
const ACCOUNT = 'the whole account';
/** The hub's labels for a quota cooldown: of one model, and of the whole account. */
const QUOTA = ['quota', 'credential_quota'];
/** The line is posted, so a key that is not plainly a model name is not repeated. */
const printable = (pair: string) => pair === ACCOUNT || /^claude-[a-z0-9.-]+$/.test(pair) ? pair : 'an unrecognised model';

const slug = (text: string) => `-${text.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-`;

/** Is any limit that applies to this model used up? Throws when the reading cannot say. */
function full(body: Record<string, unknown>, held: string, now: number) {
  // A window that has not begun, exactly 0% without a reset time, has room. An idle reading has no part that cannot be
  // read, so five hours without a date are such a window there; anywhere else they say nothing.
  const idle = !!idleReading(body, now), { meters, week, five } = usageMeters(body, now, idle);
  if (!week || (body.five_hour != null && !five && !idle)) throw Error('usage unreadable');
  if (week.utilization >= FULL || (five && five.reset > now && five.utilization >= FULL)) return true;
  return (meters ?? []).filter(m => m.utilization >= FULL).some(m => {
    if (m.kind !== 'weekly_scoped') return true;
    if (!m.model) throw Error('a full limit names no model');
    return slug(held).includes(slug(m.model));
  });
}

export async function readHubRefusals(hub: Pick<Hub, 'observations' | 'request'>, clock = Date.now): Promise<Measured> {
  const listed = await hub.observations(), accounts = listed.filter(c => !isOff(c));
  // Accounts that are switched off are refused nothing. No account at all is a list that lost them, not a zero.
  if (!listed.length) return { value: 'skip', unreadable: 'the hub lists no Claude account' };
  const held: string[] = [];
  let unreadable = 0, read = 0;
  for (const c of accounts) {
    const pairs = new Set<string>();
    let readable = Array.isArray(c.cooldowns);
    for (const x of readable ? c.cooldowns! : []) {
      // Without a reason nobody can tell whether it is a quota cooldown. Any other stated reason is not this row's.
      if (typeof x?.reason !== 'string' || !x.reason) { readable = false; continue; }
      if (!QUOTA.includes(x.reason)) continue;
      const until = Date.parse(x.retry_at ?? '');
      if (!Number.isFinite(until) || (x.scope !== 'credential' && !(x.scope === 'model' && x.model_key))) readable = false;
      else if (until - clock() > ENDS_SOON_MS) pairs.add(x.scope === 'model' ? x.model_key! : ACCOUNT);
    }
    if (pairs.size) try {
      if (!c.auth_index) throw Error('account unreadable');
      read++;
      const body = await requestUsage(hub, c.auth_index), now = clock();
      held.push(...[...pairs].filter(pair => !full(body, pair, now)));
    } catch { readable = false; }
    if (!readable) unreadable++;
  }
  // A proven refusal stands whatever else could not be read; without one, an unread account is not a zero.
  if (!held.length && unreadable) return { value: 'skip', unreadable: `cooldown or usage unreadable for ${unreadable} of ${accounts.length} accounts` };
  const say = held.length
    ? `the hub holds ${held.length} account and model pair${held.length > 1 ? 's' : ''} in a quota cooldown although a usage read shows room (${[...new Set(held.map(printable))].join(', ')})`
    : `no quota cooldown on an account with room (${read} account${read === 1 ? '' : 's'} with a lasting cooldown)`;
  return { value: held.length, threshold: 0, say };
}
