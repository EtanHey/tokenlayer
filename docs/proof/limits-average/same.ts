// The rest of the answer is byte for byte that of main: the dashed line, the burn, the resets, the past. Two ways:
// the whole answer over invented readings at many times, and the forecast itself on random limits (orders, cooldowns,
// five-hour limits, outages, levels not known). Needs main in the git-ignored .local folder:
//   mkdir -p .local/proof-base && git archive bbbe72bf | tar -x -C .local/proof-base
// then: bun docs/proof/limits-average/same.ts
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createHandler } from "../../../src/dashboard/server";
import { forecast, type Series } from "../../../src/limits/history";
import { H } from "../../../src/limits/project";
import { limitsDashboard, SATURDAY, SCENES, type SceneName } from "../../../tests/dashboard/fixtures/limits";

const base = resolve(".local/proof-base/src");
const main = { createHandler: (await import(base + "/dashboard/server.ts")).createHandler as typeof createHandler, forecast: (await import(base + "/limits/history.ts")).forecast as typeof forecast };
/** The answer once nothing newer is on its way. */
async function settled(make: typeof createHandler, scene: SceneName, at: number) {
  const d = limitsDashboard({ scene, now: () => at, createHandler: make });
  for (let i = 0; i < 200; i++) {
    const r = await d.ask("/api/limits");
    if (!r.headers.has("X-Tokenlayer-Pending")) return r.text();
    await r.arrayBuffer();
    await Bun.sleep(2);
  }
  throw Error("the answer never settled");
}
/** Without the new field, which stands last in each limit. */
const without = (text: string) => { let had = 0; const cut = JSON.stringify(JSON.parse(text), (k, v) => { if (k !== "average") return v; if (v) had++; return undefined; }); return { cut, had }; };
let answers = 0, withLine = 0;
const real = Date.now;
for (const scene of Object.keys(SCENES) as SceneName[]) for (let i = 0; i < 24; i++) {
  const at = SATURDAY + i * 7.31 * H;
  Date.now = () => at;
  const before = await settled(main.createHandler, scene, at), { cut, had } = without(await settled(createHandler, scene, at));
  assert.equal(cut, before, `${scene}, ${i}`);
  answers++;
  withLine += had;
}
Date.now = real;
// The comparison can fail: another scene is another text.
assert.notEqual(without(await settled(createHandler, "usual", SATURDAY)).cut, await settled(main.createHandler, "busy", SATURDAY));

let seed = 7;
const random = () => (seed = seed * 48271 % 2147483647) / 2147483647, pick = <T>(all: T[]) => all[Math.floor(random() * all.length)]!, now = SATURDAY;
let limits = 0, lines = 0;
for (let n = 0; n < 5000; n++) {
  const series: Series[] = Array.from({ length: pick([1, 1, 2, 2, 3]) }, (_, i) => {
    const reset = pick([null, now + random() * 168 * H, now + random() * 168 * H, now + random() * 168 * H]), low = pick([0, 5, 40, 90]) * random();
    const rows = Array.from({ length: 30 }, (_, k) => ({ at: now - (30 - k) * pick([1, 2, 3]) * H, left: Math.round(100 - (100 - low) * (k + 1) / 30), reset })).sort((a, b) => a.at - b.at);
    const shut = now + random() * 90 * H;
    return { account: "a" + i, rows, ...(random() < 0.2 ? { cool: now + random() * 30 * H } : {}), ...(random() < 0.2 ? { closed: [[shut, shut + 30 * H] as const] } : {}), ...(random() < 0.05 ? { selected: null } : {}) };
  });
  const short = random() < 0.3 ? { left: pick([0, 40, 100]), reset: now + random() * 5 * H, share: pick([26, 50]) } : undefined;
  const args = ["weekly", "x", series, now, pick([undefined, "off"]), short] as const, per_h = random() * 3;
  const { average, outagesUsual, ...rest } = forecast(...args, undefined, { weeks: 4, per_h, rate: (t) => per_h * (1 + Math.sin(t / 12 / H)) });
  const text = (f: object) => JSON.stringify(f, (_, v) => v instanceof Map ? [...v] : v);
  assert.equal(text(rest), text(main.forecast(...args)), `limit ${n}`);
  limits++;
  if (average) lines++;
}
console.log(`${answers} whole answers (${withLine} of their limits with an average line) and ${limits} random limits (${lines} with one): the same bytes as main without \`average\``);
