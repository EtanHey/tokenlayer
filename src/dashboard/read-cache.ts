import { textBody } from "./http-text";

type Body = ReturnType<typeof textBody>;
type Result = { body: Body; at: number; stale?: "refreshing" | "refresh-failed" };
type Entry = { value?: { body: Body; at: number }; inFlight?: Promise<Result>; retryAt?: number };

const RETRY_MS = 5_000;
/** What an answer says about its copy: the mark, and how old the copy is in ms. An age, not a clock time, so a browser
 * whose clock differs from the server's still knows when the copy was read. */
export function readHeaders(headers: Headers, { at, stale }: Pick<Result, "at" | "stale">) {
  if (stale) headers.set("X-Tokenlayer-Data-Stale", stale);
  const age = Date.now() - at;
  if (age >= 0) headers.set("X-Tokenlayer-Data-Age", String(age)); // below 0 the clock was put back: how old it is, nobody knows
  return headers;
}
export function readCache() {
  const entries = new Map<string, Entry>();
  async function get(key: string, ttl: number, force: boolean, read: () => Promise<unknown>): Promise<Result> {
    let entry = entries.get(key);
    if (!entry) {
      entry = {};
      entries.set(key, entry);
    }
    const slot = entry;
    const now = Date.now();
    const last = slot.value;
    // A copy, or a wait, dated further ahead than it can be is from before the clock was put back: it says nothing now.
    const age = last && last.at <= now ? now - last.at : Infinity, wait = (slot.retryAt ?? 0) - now;
    if (last && wait > 0 && wait <= RETRY_MS) return { ...last, stale: "refresh-failed" };
    if (last && age < ttl && !force && slot.retryAt === undefined) return last;

    const hadFailure = slot.retryAt !== undefined;
    slot.inFlight ??= Promise.resolve().then(async () => {
      // A returned response can carry section errors alongside current readings.
      const body = textBody(JSON.stringify(await read()));
      slot.retryAt = undefined;
      return slot.value = { body, at: Date.now() };
    }).catch((error: unknown): Result => {
      if (!last) throw error;
      slot.retryAt = Date.now() + RETRY_MS;
      return { ...last, stale: "refresh-failed" };
    }).finally(() => { slot.inFlight = undefined; });

    // A quiet page's regular poll can get a fresh read after two TTLs. Failure still retains the last good value.
    if (last && !force && age < 2 * ttl)
      return { ...last, stale: hadFailure ? "refresh-failed" : "refreshing" };
    return slot.inFlight;
  }
  // Pending refreshes can finish for their callers, but no longer populate the cache.
  /** Forget the copies whose key matches, so the next read goes to the source (an in-flight read no longer fills them). */
  const drop = (match: (key: string) => boolean) => { for (const key of [...entries.keys()]) if (match(key)) entries.delete(key); };
  return { get, clear: () => entries.clear(), drop };
}
