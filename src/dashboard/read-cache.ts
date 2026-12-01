import { textBody } from "./http-text";

type Body = ReturnType<typeof textBody>;
type Result = { body: Body; stale?: "refreshing" | "refresh-failed" };
type Source = { data: unknown; complete?: boolean };
type Entry = { value?: { body: Body; at: number }; inFlight?: Promise<Result>; retryAt?: number };

const RETRY_MS = 5_000;
export function readCache() {
  const entries = new Map<string, Entry>();
  return async (key: string, ttl: number, force: boolean, read: () => Promise<Source>): Promise<Result> => {
    let entry = entries.get(key);
    if (!entry) {
      entry = {};
      entries.set(key, entry);
    }
    const slot = entry;
    const now = Date.now();
    const last = slot.value;
    const age = last ? now - last.at : Infinity;
    if (last && now < (slot.retryAt ?? 0)) return { body: last.body, stale: "refresh-failed" };
    if (last && age < ttl && !force && slot.retryAt === undefined) return last;

    const hadFailure = slot.retryAt !== undefined;
    slot.inFlight ??= Promise.resolve().then(async () => {
      const result = await read();
      if (result.complete === false && last) throw Error("Dashboard source unavailable");
      const body = textBody(JSON.stringify(result.data));
      if (result.complete !== false) {
        slot.value = { body, at: Date.now() };
        slot.retryAt = undefined;
      }
      // Preserve the endpoint's degraded section responses if no complete value has been read yet.
      return { body };
    }).catch((error: unknown): Result => {
      if (!last) throw error;
      slot.retryAt = Date.now() + RETRY_MS;
      return { body: last.body, stale: "refresh-failed" };
    }).finally(() => { slot.inFlight = undefined; });

    // A quiet page's regular poll can get a fresh read after two TTLs. Failure still retains the last good value.
    if (last && !force && age < 2 * ttl)
      return { body: last.body, stale: hadFailure ? "refresh-failed" : "refreshing" };
    return slot.inFlight;
  };
}
