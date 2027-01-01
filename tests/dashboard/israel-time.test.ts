// The page uses Israel local time. Server recommendations also name the zone.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { arrangement } from "../../src/dashboard/advice";
import { recommend } from "../../src/dashboard/server";
import { israelZone } from "../../src/dashboard/israel-time";

const WINTER = "2026-01-16T19:00:00Z"; // Fri 21:00 in Israel, UTC+2
const SUMMER = "2026-07-17T18:00:00Z"; // Fri 21:00 in Israel, UTC+3

const browser: any = createContext({});
runInContext(readFileSync("src/dashboard/route.js", "utf8"), browser);
const { clock } = browser.TLRoute;

for (const [season, at, zone] of [["winter", WINTER, "IST"], ["summer", SUMMER, "IDT"]] as const) {
  test(`the routing clock shows a ${season} evening in Israel`, () => {
    expect(clock(Date.parse(at), Date.parse(at))).toBe("21:00");
  });
  test(`the routing clock names the day of a ${season} reset`, () => {
    expect(clock(Date.parse(at), Date.parse(at) - 86400_000)).toBe("Fri 21:00");
  });
  test(`arrangement() reason names the ${season} reset as Fri 21:00 ${zone}`, () => {
    const meter = (u: number) => ({ utilization: u, stale: false, reset: at });
    const c = (email: string, u: number) => ({ email, status: "active", weekly: meter(u), fable: meter(u), resets: { left: 2 } });
    expect(arrangement([c("h", 1), c("e", .4)], Date.parse(at) - 86400_000).reason).toContain(`resets Fri 21:00 ${zone},`);
  });
  test(`recommend() reason names the ${season} weekly reset as Fri 21:00 ${zone}`, () => {
    const r = recommend({ email: "a", weekly: { utilization: 1, stale: false, reset: at }, fable: { utilization: .5, stale: false } },
      Date.parse(at) - 86400_000);
    expect(r.reason).toContain(`(resets Fri 21:00 ${zone})`);
  });
}

test("browser and server agree on the zone every 6 h through 2026, both DST changes included", () => {
  const seen = new Set<string>();
  for (let t = Date.parse("2026-01-01T00:00:00Z"); t < Date.parse("2027-01-01T00:00:00Z"); t += 6 * 3600_000) {
    const d = new Date(t);
    expect(clock(t, t)).toBe(new Date(t + (israelZone(d) === "IST" ? 2 : 3) * 3600_000).toISOString().slice(11, 16));
    seen.add(israelZone(d));
  }
  expect([...seen].sort()).toEqual(["IDT", "IST"]);
});
