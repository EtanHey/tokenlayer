import { readFileSync } from "node:fs";
const marks = readFileSync(new URL("./marks.js", import.meta.url), "utf8");
const credits = readFileSync(new URL("./credits.js", import.meta.url), "utf8");
/** Usage limits (limits.js) needs the marks and the API credits under its cards (credits.js): the server answers with the finished forecast. */
export const limitsSource = (source: string) => marks + credits + source;
