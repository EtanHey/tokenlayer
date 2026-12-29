import { expect, test } from "bun:test";
import { tick } from "../../src/steer/steer";
import type { Credential, SnapshotRow } from "../../src/steer/types";

const now = Date.now();
const next = Math.floor(now / 1000) + 3600;
const iso = new Date(next * 1000).toISOString();
const five = "anthropic-ratelimit-unified-5h-reset";
const week = "anthropic-ratelimit-unified-7d-reset";

function account(id: string, signals: Record<string, string>, priority = 0): Credential {
  return { id, provider: "claude", account_type: "oauth", priority, quota: { signals } };
}

async function report(files: Credential[]) {
  const lines: string[] = [];
  const snapshots: SnapshotRow[][] = [];
  const result = await tick({ list: async () => files, setPriority: async () => { throw Error("read only"); } }, {
    now, log: line => lines.push(line), onSnapshot: rows => void snapshots.push(rows),
  });
  expect(result.errors).toBe(0);
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]).toHaveLength(files.length);
  return { lines, rows: snapshots[0]! };
}

test("tick logs an unknown weekly reset for microseconds in a seconds field and ranks the valid reset first", async () => {
  const signals = { [week]: String(next * 1_000_000), "anthropic-ratelimit-unified-7d-utilization": "0.4" };
  const { lines, rows } = await report([account("a", signals), account("b", { [five]: String(next) })]);
  expect(lines[0]).toContain("priority 0->50 7d_reset=? 5h_reset=?");
  expect(lines[1]).toContain(`priority 0->100 7d_reset=? 5h_reset=${iso}`);
  expect(rows[0]).toMatchObject({ reset_7d: null, utilization_7d: 0.4, signals });
  expect(rows[1]!.reset_5h).toBe(iso.replace("T", " ").slice(0, -1));
});

test("tick snapshots a held credential even when its five-hour reset overflows during conversion", async () => {
  const { lines, rows } = await report([
    account("a", { [five]: "1e308", [week]: String(next) }, 100),
    account("b", { [week]: String(next + 60) }, 50),
  ]);
  expect(lines).toEqual([]);
  expect(rows[0]).toMatchObject({ reset_5h: null, reset_7d: iso.replace("T", " ").slice(0, -1), action: "hold" });
  expect(rows[1]!.action).toBe("hold");
});
