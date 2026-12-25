/** The hub's own "no account can serve", as Claude Code prints it as the last message of a T3 thread. */
export type Refusal = { status: 401 | 429 | 503; model?: string; waitMs?: number };

const SHOWN = /^(?:Failed to authenticate\. )?API Error: (?:Request rejected \((\d{3})\) · |(\d{3}) )([\s\S]*)$/;
/** The hub adds this to its answer, and also to the provider's words on the very first refusal. No provider writes it. */
const WAIT = /\(retry after ((?:\d+(?:\.\d+)?(?:h|ms|m|s))+)\)/;
const UNIT = { h: 3600_000, m: 60_000, s: 1000, ms: 1 };

/** Go's duration text, such as 14h9m31s. */
export function duration(text: string) {
  return [...text.matchAll(/(\d+(?:\.\d+)?)(h|ms|m|s)/g)].reduce((sum, [, n, unit]) => sum + Number(n) * UNIT[unit as keyof typeof UNIT], 0);
}

/**
 * `text`: the thread's last message. `code`: T3's own code for the failed run. Both must say the same status, so an agent
 * that merely quotes a refusal never counts. Three forms: every account cooling down (429, or 401 while a sign-in is
 * missing), the provider's own words with the hub's wait after them, and 503 when an account's token no longer works.
 */
export function hubRefusal(text: unknown, code: unknown): Refusal | undefined {
  const m = typeof text === "string" ? SHOWN.exec(text) : null;
  if (!m) return undefined;
  const status = Number(m[1] ?? m[2]), body = m[3]!;
  if (code !== `api_error_${status}`) return undefined;
  const wait = WAIT.exec(body)?.[1], waitMs = wait === undefined ? {} : { waitMs: duration(wait) };
  if (status === 503) {
    const model = /^auth_unavailable: no auth available \([^)]*\bmodel=([^;,)\s]+)/.exec(body)?.[1];
    return model ? { status, model, ...waitMs } : undefined;
  }
  if (status !== 429 && status !== 401) return undefined;
  const model = /^All credentials for model (\S+) are cooling down/.exec(body)?.[1];
  return model || wait !== undefined ? { status, ...(model ? { model } : {}), ...waitMs } : undefined;
}
