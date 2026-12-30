import { afterEach, beforeEach, expect, test } from "bun:test";
import { routingDashboard, SATURDAY as now } from "../dashboard/fixtures/routing";
import { H, type Point } from "../../src/limits/project";
import { fiveHourUntil } from "../../src/limits/answer";
import { quota } from "../../src/dashboard/server";

const clock = Date.now, reset = now + 2.5 * H;
beforeEach(() => { Date.now = () => now; });
afterEach(() => { Date.now = clock; });

for (const scene of ["five", "paused"] as const) test(`routing waits for ${scene} and uses the other account meanwhile`, async () => {
  const d = routingDashboard({ scene });
  try {
    const [first, second] = (await d.settled()).accounts;
    const until = scene === "five" ? reset : now + 3 * H;
    expect([first.plan[0][0], second.plan[0]]).toEqual([until, [now, until]]);
  } finally { d.close(); }
});

test("one account holds both Claude balances until its five-hour reset", async () => {
  const d = routingDashboard({ scene: "five" });
  try {
    const [one] = await d.hub.observations();
    d.hub.observations = async () => [one!];
    const { cards } = await (await d.ask("/api/limits")).json() as { cards: { limits: { future: Point[] }[] }[] };
    expect(cards[0].limits.map(({ future }) => future.find(([t, left]) =>
      t === reset && left === future[0][1])?.[0])).toEqual([reset, reset]);
  } finally { d.close(); }
});

const prefix = "Anthropic-Ratelimit-Unified-5h-";
for (const scene of ["usual", "five", "paused", "99%"] as const) test(`five-hour helper matches the card at ${scene}`, async () => {
  const d = routingDashboard({ scene: scene === "99%" ? "usual" : scene });
  try {
    const rows = await d.hub.observations(), first = rows[0];
    if (scene === "99%") Object.assign(first.quota!.signals!, {
      [prefix + "Status"]: "allowed", [prefix + "Utilization"]: "0.99", [prefix + "Reset"]: String(reset / 1000),
    });
    d.hub.observations = async () => rows;
    const { out, plan } = (await d.settled()).accounts[0];
    expect(fiveHourUntil(quota(first.quota, "5h"), now)).toBe(out?.why === "five" ? out.until : null);
    if (scene === "99%") expect(plan[0][0]).toBe(now);
  } finally { d.close(); }
});

const later = (h: number) => new Date(now + h * H).toISOString();
for (const [name, hours, scene, change] of [
  ["expired", 0, "usual", { end: -1 }],
  ["missing reset", 0, "five", { end: null }],
  ["blocked without retry", 0, "paused", { blocked: true }],
  ["retry alone", 2, "paused", { retry: 2 }],
  ["rejected below 100%", 2.5, "five", { used: "0.99" }],
  ["full but allowed", 2.5, "five", { status: "allowed" }],
  ["later retry", 4, "five", { retry: 4 }],
  ["later cooldown", 5, "five", { retry: 4, cooldown: 5 }],
  ["earlier retry", 2.5, "five", { retry: 1 }],
  ["equal retry", 2.5, "five", { retry: 2.5 }],
  ["unknown pause end", 2.5, "five", { blocked: true }],
] as const) test(`routing waits only for a known pause end: ${name}`, async () => {
  const d = routingDashboard({ scene });
  try {
    const rows = await d.hub.observations(), first = rows[0], signals = first.quota!.signals!;
    if (scene === "paused") {
      delete first.cooldowns;
      delete first.next_retry_after;
    }
    if ("end" in change) {
      signals[prefix + "Status"] = "rejected";
      if (change.end === null) delete signals[prefix + "Reset"];
      else signals[prefix + "Reset"] = String((now + change.end * H) / 1000);
    }
    if ("used" in change) signals[prefix + "Utilization"] = change.used;
    if ("status" in change) signals[prefix + "Status"] = change.status;
    if ("blocked" in change) first.quota_blocked = change.blocked;
    if ("retry" in change) first.next_retry_after = later(change.retry);
    if ("cooldown" in change) first.cooldowns = [{ scope: "credential", retry_at: later(change.cooldown) }];
    d.hub.observations = async () => rows;
    const { plan, out } = (await d.settled()).accounts[0];
    expect(plan[0][0]).toBe(now + hours * H);
    if (scene === "five" && ("retry" in change || "blocked" in change))
      expect(out).toEqual({ why: hours > 2.5 ? "paused" : "five", until: plan[0][0] });
  } finally { d.close(); }
});
