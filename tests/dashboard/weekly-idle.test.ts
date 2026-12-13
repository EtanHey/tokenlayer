import { expect, test } from "bun:test";
import { arrangement } from "../../src/dashboard/advice";
import { recommend } from "../../src/dashboard/server";
import * as overview from "../../src/dashboard/overview";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { defaults, usable } from "../../src/fable/core";
import { models, observed } from "../fable/fixtures";

const { history, historySQL, meter, weeklyGaps } = overview;
const H = 3600_000, now = Math.floor(Date.now() / H) * H;
const iso = (at: number) => new Date(at).toISOString();
const reset = now + 160 * H;
const weekly = meter({ utilization: .96, status: "allowed_warning", reset, observed_at: iso(now) }, now);
const row = (ago: number, u: number | null, credential = "a") => ({
  credential, hour: now - ago * H, read_at: now - ago * H + 1000, reset, u, requests: "2",
});

test("history counts headerless requests without creating readings or spurious resets", () => {
  expect(historySQL).toContain("count() AS requests");
  expect(historySQL).not.toContain("AND mapContains(ratelimit, 'anthropic-ratelimit-unified-7d-utilization')");
  expect(history([row(6, .1), { ...row(5, null), reset: 0 }, row(4, .2)])
    .map(r => [r.pct, r.reset_point])).toEqual([[10, false], [20, false]]);
});

test("only zero-request hours in this account's current week are idle", () => {
  const rows = [row(10, .9), row(7, .3, "b"), row(5, .3), row(4, null), row(1, .95)];
  expect(weeklyGaps(rows, "a", weekly, now)).toEqual([
    { from: now - 8 * H, to: now - 5 * H, idle: true },
    { from: now - 4 * H, to: now - 3 * H, idle: false },
    { from: now - 3 * H, to: now - H, idle: true },
  ]);
});

test("failed history, stale meters and unknown counts cannot prove inactivity", () => {
  expect(weeklyGaps(null, "a", weekly, now)).toEqual([]);
  expect(weeklyGaps([row(2, .9)], "a", { ...weekly, state: "stale" }, now)).toEqual([]);
  expect(weeklyGaps([{ ...row(2, .9), requests: undefined }], "a", weekly, now)).toEqual([]);
});

const account = (email: string, w: number, f: number) => ({
  email, status: "active", weekly: { utilization: w, stale: false, reset: iso(reset), status: "allowed_warning" },
  fable: { utilization: f, stale: false, reset: iso(reset), status: "allowed" },
});

test("reset-first advice keeps the served account even at the old weekly and Fable limits", () => {
  const top = { ...account("a", .96, .995), priority: 100 };
  expect(recommend(top, defaults().thresholds, now).verdict).toBe("wait");
  expect(arrangement([top, account("b", .2, .1)], now)).toMatchObject({ keepOff: false, account: "a" });
  const cooling = { ...top, next_retry_after: iso(now + H) };
  expect(arrangement([cooling, account("b", .2, .1)], now).reason).toContain("cooldown");
  expect(arrangement([cooling, account("b", .2, .1)], now + 2 * H).keepOff).toBe(false);
  top.weekly.status = "rejected";
  expect(arrangement([top, account("b", .2, .1)], now).keepOff).toBe(true);
  expect(recommend(top, {}, now).reason).toContain("weekly cap reached");
});

test("reset-first usability requires refusal evidence before treating a low balance as out", () => {
  const s = defaults(), c = observed("a", .96, .995);
  const active = (model: string) => usable(s, c, model);
  expect(models.map(active)).toEqual([true, true, true]);
  c.next_retry_after = iso(Date.now() + H);
  expect(active(models[1])).toBe(false);
  c.next_retry_after = iso(Date.now() - H);
  c.cooldowns = [{ scope: "model", model_key: models[0], remaining_seconds: 60 }];
  expect(models.map(active)).toEqual([false, true, true]);
  c.cooldowns = [];
  c.quota!.signals!["Anthropic-Ratelimit-Unified-7d-Status"] = "rejected";
  expect(active(models[1])).toBe(false);
  expect(usable(s, observed("a", 1), models[1])).toBe(false);
  expect(usable(s, observed("a", .5, 1), models[0])).toBe(false);
});

test("a low balance does not take a serving lane out before refusal", () => {
  const ctx = createContext({});
  for (const file of ["model-families", "routing"])
    runInContext(readFileSync(`src/dashboard/${file}.js`, "utf8"), ctx);
  const top = account("a", .96, .995);
  const out = (model: string) => ctx.RT.laneOut(top, [model], now).out;
  expect(models.map(out)).toEqual([false, false, false]);
  expect(ctx.RT.laneOut({ ...top, next_retry_after: iso(now + H) }, [models[0]], now).out).toBe(true);
  top.fable.status = "rejected";
  expect(models.map(out)).toEqual([true, false, false]);
});
