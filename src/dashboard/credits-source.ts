// The API credits on Usage limits: the M4's block (vendors-m4.json, each minute) and this Mac's own requests, together.
// Nothing here asks a vendor or the store.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { redactDeep } from "../lib/redact";
import { within } from "../lib/within";
import { API_SPEND, OLD_MS, blockOf, emptyCache, keyOf, live, readSpend, split, together, type ApiBlock, type Count, type CreditState } from "../usage/api-credits";

export const M4_FILE = join(homedir(), ".config/tokenlayer/vendors-m4.json");
const SAID = 5; // purposes in the readout; the rest is one line

/** The M4's block as it reached this Mac. Null: the M4 has no credits typed in, or never sent anything. Anything else that is
 * not a sound block is an error, so that a damaged file is never taken for "no credits". */
export async function deliveredBlock(path = M4_FILE): Promise<ApiBlock | null> {
  const text = await readFile(path, "utf8").catch(error => error?.code === "ENOENT" ? null : Promise.reject(error));
  const api = text === null ? undefined : JSON.parse(text).api;
  if (api === undefined) return null;
  const block = blockOf(api);
  if (!block) throw Error("unusable block");
  return block;
}

function purposes(spent: CreditState["spent"]) {
  const named = spent.filter(s => s.purpose !== "Other").slice(0, SAID), rest = spent.filter(s => !named.includes(s)).reduce((sum, s) => sum + s.usd, 0);
  return redactDeep(rest > 0 ? [...named, { purpose: "Other", usd: rest }] : named) as CreditState["spent"];
}

/** What the page is told, or nothing when no credit runs. `old`: the M4 has not reported for ten minutes, or a file cannot
 * be read; the numbers are then the last good ones, and `at` is when they were counted. */
export function creditsSource(path = M4_FILE, dir = API_SPEND, limitMs?: number) {
  const cache = emptyCache();
  let block: ApiBlock | null = null, own: Count = { first: null, spent: [] };
  // True when both were read. What was not keeps its last good numbers.
  const read = async (now: number) => {
    let good = true;
    const miss = () => { good = false; };
    await deliveredBlock(path).then(b => { block = b; }).catch(miss);
    if (block) await readSpend(dir, block.credits, now, cache).then(count => { own = count; }).catch(miss);
    return good;
  };
  // One read at a time. One that did not come back in time is not waited for again.
  let reading: Promise<boolean> | null = null, slow = false;
  return async (now: number) => {
    reading ??= read(now).finally(() => { reading = null; slow = false; });
    const missed = slow || !await within(reading, limitMs).catch(() => { slow = reading !== null; return false; });
    if (!block) return;
    const { credits, ends, observed_at } = block;
    const rows = split(credits, together(block, own)).filter(c => live(c, now)).map(c => {
      const key = keyOf(c, ends, now);
      return { id: c.id, service: c.service, account: c.account, usd: c.usd, left: c.left, loose: c.loose, expires: c.expires, since: c.since,
        before: c.before?.usd ?? 0, spent: purposes(c.spent), ...(key && { ends: key.expires }) };
    });
    if (rows.length) return { at: observed_at, old: missed || now - Date.parse(observed_at) > OLD_MS, credits: rows };
  };
}
export type CreditsAnswer = Awaited<ReturnType<ReturnType<typeof creditsSource>>>;
