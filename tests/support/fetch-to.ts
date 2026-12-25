import { spyOn } from "bun:test";

/**
 * Record (and optionally fail) only requests to one origin; every other fetch goes through untouched. A process-wide
 * count, or `mockImplementationOnce`, would also see other in-process fetches, such as tests/preload.ts's pre-warmed
 * servers polling /ping. `failure` gets the number of the call to that origin, from 1.
 */
export function fetchTo(origin: string, failure: (call: number) => typeof fetch | undefined = () => undefined) {
  const real = globalThis.fetch;
  const target = new URL(origin).origin;
  const calls: string[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation(Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const href = input instanceof Request ? input.url : String(input);
    if (new URL(href).origin !== target) return real(input, init);
    calls.push(href.replace(/\?.*$/, ""));
    return (failure(calls.length) ?? real)(input, init);
  }, { preconnect: real.preconnect }) as typeof fetch);
  return { calls, restore: () => spy.mockRestore() };
}
