import { afterEach, beforeEach, expect, test } from "bun:test";
import { routingDashboard, SATURDAY as now } from "../dashboard/fixtures/routing";
import { H, type Point } from "../../src/limits/project";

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
    const { cards } = await (await d.ask("/api/limits")).json() as any;
    expect(cards[0].limits.map(({ future }: { future: Point[] }) =>
      future.filter(([, left]) => left === future[0]![1]).find(([t]) => t === reset)?.[0])).toEqual([reset, reset]);
  } finally { d.close(); }
});
