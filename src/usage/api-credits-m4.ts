import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { labeller } from '../dashboard/overview';
import { writeErr } from '../lib/egress';
import { redactDeep } from '../lib/redact';
import { blockOf, keyEnds, needed, readSpendKept, typedCredits, type ApiBlock } from './api-credits';

const text = (path: string) => readFile(path, 'utf8').catch(error => error?.code === 'ENOENT' ? null : Promise.reject(error));
/** The `api` block of usage.json: the typed credits, the ends of their keys and this Mac's own requests. Nothing without the
 * typed file. What cannot be read leaves the block of before, with its own time, so it shows as old; it never stops the writer. */
export async function creditsBlock(config: string, dir: string, now: number, log: (message: string) => void = writeErr): Promise<ApiBlock | undefined> {
  const before = async () => blockOf(JSON.parse(await text(join(config, 'usage.json')) ?? '{}').api) ?? undefined;
  try {
    const typed = await text(join(config, 'api-credits.json'));
    if (typed === null) return;
    const all = typedCredits(typed), credits = needed(all, now), files = new Set(credits.flatMap(c => c.files));
    const count = await readSpendKept(join(config, 'api-spend-cache.json'), dir, credits, now);
    const ends = await text(join(dir, 'key-dates.json')).then(dates => dates === null ? [] : keyEnds(dates, files)).catch(async () => {
      log('The end dates of the API keys cannot be read');
      return (await before().catch(() => undefined))?.ends ?? [];
    });
    // An account by the short name that the pages give it: no address leaves the typed file.
    const addresses = [...new Set(all.flatMap(c => c.account ?? []))], name = labeller(addresses);
    const block = redactDeep({observed_at:new Date(now).toISOString(), ...count, ends,
      credits:credits.map(c => ({...c, account:c.account && name(c.account)}))}) as ApiBlock;
    // The M1 takes no vendor snapshot over 64 KB, and the provider cards stand on the same file.
    if (JSON.stringify(block).length > 40_000) throw Error('too large');
    return block;
  } catch {
    log('The API credits cannot be read');
    return before().catch(() => undefined);
  }
}
