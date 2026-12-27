// /api/spend and /api/overview answer as main does, byte for byte, for every range they know, over the same invented
// history. Unpack main first (see capture.ts), then from the repo root: bun docs/proof/spend-page/same.ts
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { SATURDAY, SCENES, spendDashboard, type SceneName } from "../../../tests/dashboard/fixtures/spend";

const at = SATURDAY + 37 * 60_000, { createHandler, } = await import(resolve(".local/proof-base/src/dashboard/server.ts")), { page } = await import(resolve(".local/proof-base/src/dashboard/page.ts"));
Date.now = () => at;
let same = 0, bytes = 0;
for (const scene of Object.keys(SCENES) as SceneName[]) {
  const now = () => at, before = spendDashboard({ scene, now, createHandler, page }), after = spendDashboard({ scene, now });
  for (const path of ["/api/spend", ...["week", "lastweek", "30d", "90d", "all", "wrong"].flatMap((s) => [`/api/spend?span=${s}`, `/api/overview?spend=${s}`]), "/api/overview", "/api/overview?section=spend", "/api/overview?agents=30d&section=agents"]) {
    const [a, b] = await Promise.all([before, after].map(async (d) => { const r = await d.ask(path); return { status: r.status, body: await r.text() }; }));
    assert.deepEqual(b, a, `${scene} ${path}`);
    same++; bytes += a!.body.length;
  }
}
console.log(`${same} answers, ${bytes.toLocaleString("en")} bytes: the same before and after`);
