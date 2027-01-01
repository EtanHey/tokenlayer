import { readFileSync } from "node:fs";
import { dispatchPool } from "../lib/pool-dispatch";
const marks = readFileSync(new URL("./marks.js", import.meta.url), "utf8");
const credits = readFileSync(new URL("./credits.js", import.meta.url), "utf8");
/** Serve and test the exact same classic script, with the lab marks and the shared pure dispatcher bundled in. */
export function overviewSource(source: string) {
  return `globalThis.TLDispatchPool = ${dispatchPool.toString()};\n${marks}${source}`;
}
/** Usage limits (limits.js) needs the marks and the API credits under its cards (credits.js): the server answers with the finished forecast. */
export const limitsSource = (source: string) => marks + credits + source;
