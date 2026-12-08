import { dispatchPool } from "../lib/pool-dispatch";
/** Serve and test the exact same classic script, with the shared pure dispatcher bundled in. */
export function overviewSource(source: string) {
  return `globalThis.TLDispatchPool = ${dispatchPool.toString()};\n${source}`;
}
