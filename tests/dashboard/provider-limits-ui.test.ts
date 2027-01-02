// Verify the actual windows transferred from synthetic provider caches.
import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readVendors } from "../../src/usage/vendors";
import { envelope } from "../../src/usage/vendor-transfer";
import { readVendorSnapshot } from "../../src/dashboard/vendors";

const H = 3_600_000, D = 24 * H;
const now = Math.floor(Date.now() / H) * H;
const iso = (t: number) => new Date(t).toISOString();

async function snapshotFrom(caches: Record<string, unknown>) {
  const dir = await mkdtemp(join(tmpdir(), "tl-limits-ui-"));
  try {
    for (const [file, c] of Object.entries(caches)) await writeFile(join(dir, file), JSON.stringify(c));
    const v = await readVendors(dir, now);
    const s = await readVendorSnapshot(async () => ({ text: JSON.stringify(envelope(v, now)), mtimeMs: now }), now);
    if ("error" in s) throw Error(s.error);
    return { vendors: s.vendors };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
test("Codex transfers 5-hour, weekly zero and monthly credit readings", async () => {
  const v = await snapshotFrom({ "codex.json": { driver: "codex", instanceId: "codex", usageLimits: { checkedAt: iso(now - 30_000), windows: [
    { id: "primary", kind: "session", usedPercent: 41, resetsAt: iso(now + 2 * H), windowDurationMins: 300 },
    { id: "secondary", kind: "weekly", usedPercent: 0, resetsAt: iso(now + 5 * D), windowDurationMins: 10080 },
    { id: "individual", kind: "monthly", usedPercent: 12, resetsAt: iso(now + 20 * D) },
  ] } } });
  expect(v.vendors.codex.pct).toBe(41);
  expect(v.vendors.codex.windows?.map(w => [w.id, w.pct, w.kind])).toEqual([
    ["primary", 41, "session"], ["secondary", 0, "weekly"], ["individual", 12, "monthly"],
  ]);
});

test("Grok Build transfers three monthly meters including a genuine zero", async () => {
  const meter = (id: string, usedPercent: number) => ({ id, kind: "monthly", usedPercent, resetsAt: iso(now + 11 * D), windowDurationMins: 43200 });
  const v = await snapshotFrom({ "cursor.json": { driver: "cursor", instanceId: "cursor", usageLimits: { checkedAt: iso(now - 30_000),
    windows: [meter("totalPercentUsed", 23), meter("autoPercentUsed", 9), meter("apiPercentUsed", 0)] } } });
  expect(v.vendors.cursor.name).toBe("Grok Build");
  expect(v.vendors.cursor.windows?.map(w => [w.id, w.pct, w.window])).toEqual([
    ["totalPercentUsed", 23, "30d"], ["autoPercentUsed", 9, "30d"], ["apiPercentUsed", 0, "30d"],
  ]);
});
