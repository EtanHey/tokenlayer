import { expect, test } from "bun:test";
import { drainRank, plan, type RecoveryCheck } from "../../src/fable/core";
import { idleReading, reconcile, servedNow } from "../../src/fable/recovery";
import { models, observed, state } from "./fixtures";

const hour = 3_600_000, p = "anthropic-ratelimit-unified-";
const iso = (t: number) => new Date(t).toISOString();
function setup() {
  const now = Math.floor(Date.now() / 1000) * 1000, s = state();
  s.mode = "partition";
  const a = observed("a"), b = observed("b");
  for (const c of [a, b]) {
    c.email = s.baseline[c.id].email = c.id + "@example.com";
    c.provider = "claude";
    c.account_type = "oauth";
    c.model_quotas = {};
  }
  const end = (hours: number) => String((now + hours * hour) / 1000);
  b.quota = { observed_at: iso(now), signals: { [p+"7d-reset"]: end(45) } };
  a.quota = { observed_at: iso(now), signals: { [p+"status"]: "rejected" } };
  function read(t: number): RecoveryCheck {
    const r: RecoveryCheck = { index: "a", checkedAt: t, answeredAt: t, result: "checked",
      session: { utilization: 0.1, reset: t + hour },
      meters: { weekly: { source: "usage", observedAt: t, utilization: 0.2, reset: now + 12 * hour } } };
    s.recovery = { a: r };
    return r;
  }
  return { now, s, a, b, end, read };
}

for (const name of ["", "5h-", "7d-"]) test(`later usage clears undated ${name || "unified"} refusal on all 72 reads`, () => {
  const { now, s, a, b, read } = setup();
  a.quota!.signals = { [p+name+"status"]: "rejected" };
  a.cooldowns = [{ scope: "credential", retry_at: iso(now + 90_000) }];
  expect(plan(s, [a,b], now).desired.b.priority).toBe(100);
  a.cooldowns = [];
  let wrong = 0;
  for (let i = 1; i <= 72; i++) {
    const t = now + i * 300_000;
    read(t);
    expect(servedNow(s, [a], models[1], t, now)).toBe(true);
    if (drainRank(s, a, t).rank !== 0 || plan(s, [a,b], t).desired.a.priority !== 100) wrong++;
  }
  expect(wrong).toBe(0);
});

for (const signal of ["status", "5h-status"]) test(`weekly usage alone clears undated ${signal} for twelve hours`, () => {
  const { now, s, a, read } = setup();
  a.quota!.signals = { [p + signal]: "rejected" };
  let blocked = 0;
  for (let i = 1; i <= 144; i++) {
    const t = now + i * 300_000;
    const r = read(t);
    r.session = undefined;
    r.meters!.weekly!.utilization = 0.4;
    r.meters!.weekly!.reset = now + 24 * hour;
    if (drainRank(s, a, t).rank === 2) blocked++;
  }
  expect(blocked).toBe(0);
});

for (const signal of ["status", "5h-status"]) {
  test(`ordinary and idle readings agree without a session after ${signal}`, () => {
    const { now, s, a, read } = setup(), t = now + 1000;
    a.quota!.signals = { [p + signal]: "rejected" };
    const r = read(t);
    r.session = undefined;
    const ordinary = drainRank(s, a, t).rank;
    r.idle = idleReading({
      seven_day: { utilization: 20, resets_at: iso(now + 12 * hour) },
      limits: [{ kind: "weekly_scoped", scope: { model: { display_name: "Fable" } },
        percent: 0, resets_at: null }],
    }, t);
    expect(r.idle).toMatchObject({ five: 0, weekly: 0.2 });
    expect([ordinary, drainRank(s, a, t).rank]).toEqual([0, 0]);
  });

  test(`weekly-only checks change the order just once in six hours after ${signal}`, () => {
    const { now, s, a, b, read } = setup();
    a.quota!.signals = { [p + signal]: "rejected" };
    const first = (t: number) => plan(s, [a, b], t).desired.a.priority === 100;
    const order = [first(now)];
    for (let elapsed = 30_000; elapsed <= 6 * hour; elapsed += 30_000) {
      const t = now + elapsed;
      const next = first(t);
      if (next !== order.at(-1)) order.push(next);
      if (elapsed % 300_000 === 0) read(t).session = undefined;
    }
    expect(order).toEqual([false, true]);
  });
}

test("a general refusal needs later fresh matching usage with room in every named window", () => {
  const { now, s, a, read, end } = setup(), t = now + 1000;
  const blocked = (at = t) => expect(drainRank(s, a, at).rank).toBe(2);
  blocked(now + 12 * hour);
  read(now - 1); blocked();
  read(now); blocked();
  read(t); blocked(t + 600_001);
  read(t).index = "other"; blocked();
  const weeklyOnly = read(t);
  weeklyOnly.session = undefined;
  expect(drainRank(s, a, t).rank).toBe(0);
  weeklyOnly.five = null; blocked();
  read(t).session!.reset = t; blocked();
  read(t).five = null; blocked();
  read(t).meters = {}; blocked();
  read(t).meters!.weekly!.source = "hub"; blocked();
  read(t).session!.utilization = 1; blocked();
  read(t).five = { utilization: 1, reset: t + hour }; blocked();
  read(t).meters!.weekly!.utilization = 1; blocked();
  read(t);
  a.cooldowns = [{ scope: "credential", retry_at: iso(t + hour) }]; blocked();
  a.cooldowns = [];
  a.quota!.signals![p+"reset"] = end(1); blocked();
  a.quota!.signals = { [p+"5h-status"]: "rejected", [p+"5h-reset"]: end(1) }; blocked();
});

test("the rank stays open between usage checks every five and a half minutes", () => {
  const { now, s, a, read } = setup(), start = now + 1000;
  read(start);
  let blocked = 0;
  for (let elapsed = 30_000; elapsed <= hour; elapsed += 30_000) {
    const t = start + elapsed;
    // The planner runs before the usage check on the same tick.
    if (drainRank(s, a, t).rank !== 0) blocked++;
    if (elapsed % 330_000 === 0) read(t);
  }
  expect(blocked).toBe(0);
});

for (const name of ["", "5h-", "7d-"]) test(`idle usage clears an undated ${name || "unified"} refusal`, () => {
  const { now, s, a, read } = setup(), t = now + 1000;
  a.quota!.signals = { [p+name+"status"]: "rejected" };
  const r = read(t);
  r.meters = {};
  r.session = undefined;
  const idle = idleReading({ five_hour: { utilization: 0, resets_at: null },
    seven_day: { utilization: 0, resets_at: null } }, t)!;
  for (const change of [{ five: 1 }, { weekly: 1 }, { at: now - 1 }]) {
    r.idle = { ...idle, ...change };
    expect(drainRank(s, a, t).rank).toBe(2);
  }
  r.idle = idle;
  r.index = "other";
  expect(drainRank(s, a, t).rank).toBe(2);
  r.index = "a";
  expect(drainRank(s, a, t + 600_001).rank).toBe(name === "7d-" ? 0 : 2);
  expect(drainRank(s, a, t + 600_000).rank).toBe(0);
});

test("a zero weekly usage meter with no reset shows room", () => {
  const { now, s, a, read } = setup(), t = now + 1000;
  const weekly = read(t).meters!.weekly!;
  Object.assign(weekly, { utilization: 0, reset: null });
  expect(drainRank(s, a, t).rank).toBe(0);
});

for (const mode of ["partition", "drain", "manual", "auto", "off"] as const)
test(`${mode} drops an undated weekly rejection after five minutes`, () => {
  const { now, s, a } = setup();
  s.mode = mode;
  a.quota!.signals = { [p+"7d-status"]: "rejected" };
  expect(drainRank(s, a, now + 300_000).rank).toBe(2);
  expect(drainRank(s, a, now + 300_001).rank).toBe(0);
});

test("a later reading clears a refusal unless it names a full or unreadable window for it", () => {
  const { now, s, a, read } = setup(), t = now + 1000;
  a.quota!.signals = { [p+"7d-status"]: "rejected" };
  expect(drainRank(s, a, t).rank).toBe(2);
  read(t).session = undefined;
  expect(drainRank(s, a, t).rank).toBe(0);
  a.quota!.signals = { [p+"5h-status"]: "rejected" };
  expect(drainRank(s, a, t).rank).toBe(0);
  read(t).session!.utilization = 1;
  expect(drainRank(s, a, t).rank).toBe(2);
  read(t).five = null;
  expect(drainRank(s, a, t).rank).toBe(2);
  read(t).meters = {};
  expect(drainRank(s, a, t).rank).toBe(2);
  read(t);
  expect(drainRank(s, a, t).rank).toBe(0);
  expect(a.quota!.signals[p+"5h-status"]).toBe("rejected");
});

test("a stale answer cannot redate five-hour room from before a refusal", async () => {
  const { now, s, a } = setup();
  a.quota = null;
  async function poll(t: number, stale = false) {
    let lists = 0;
    const body = {
      five_hour: { utilization: 10, resets_at: iso(now + hour) },
      seven_day: { utilization: 20, resets_at: iso(now + 12 * hour) },
      limits: [{ kind: "weekly_scoped", scope: { model: { display_name: "Fable" } },
        percent: t === now ? 80 : 1, resets_at: iso(now + 12 * hour) }],
    };
    await reconcile(s, {
      observations: async () => stale && ++lists > 1 ? [] : [a],
      request: async () => ({ status_code: 200, body: JSON.stringify(body) }),
    }, () => {}, () => t);
  }
  await poll(now);
  const refused = now + 1000, staleAt = now + 300_000, cleanAt = now + 600_000;
  a.quota = { observed_at: iso(refused), signals: { [p+"5h-status"]: "rejected" } };
  await poll(staleAt, true);
  expect(s.recovery!.a).toMatchObject({ result: "stale", answeredAt: staleAt,
    meters: { weekly: { observedAt: now } }, five: { utilization: 0.1 } });
  expect(servedNow(s, [a], models[1], staleAt, refused)).toBe(false);
  expect(drainRank(s, a, staleAt).rank).toBe(2);
  await poll(cleanAt);
  expect(servedNow(s, [a], models[1], cleanAt, refused)).toBe(true);
  expect(drainRank(s, a, cleanAt).rank).toBe(0);
});

for (const present of [true, false]) {
  test(`new weekly reset wins after rollover, percentage present=${present}`, () => {
    const { now, s, a, b, read, end } = setup();
    read(now).meters!.weekly!.reset = now + hour;
    const t = now + 4 * hour;
    a.quota = { observed_at: iso(t), signals: { [p+"7d-status"]: "allowed", [p+"7d-reset"]: end(172) } };
    if (present) a.quota.signals![p+"7d-utilization"] = "0.01";
    b.quota = { observed_at: iso(t), signals: { [p+"7d-reset"]: end(170) } };
    expect([(drainRank(s,a,t).reset - t) / hour, plan(s,[a,b],t).desired.b.priority]).toEqual([168, 100]);
  });
  test(`older usage cannot end a newer weekly refusal, percentage present=${present}`, () => {
    const { now, s, a, read, end } = setup();
    read(now - 1000);
    a.quota!.signals = { [p+"7d-status"]: "rejected", [p+"7d-reset"]: end(12) };
    if (present) a.quota!.signals[p+"7d-utilization"] = "1";
    expect([0,300,301].map(age => drainRank(s,a,now + age * 1000).rank)).toEqual([2,2,2]);
  });
}

for (const seconds of [-1, 1, 60, 61, 3600]) {
  test(`older full usage with a reset offset of ${seconds}s keeps the header clock`, () => {
    const { now, s, a, read, end } = setup();
    const weekly = read(now - 1000).meters!.weekly!;
    weekly.utilization = 1;
    weekly.reset += seconds * 1000;
    a.quota!.signals = { [p+"7d-reset"]: end(12) };
    expect(drainRank(s, a, now)).toMatchObject({
      rank: Math.abs(seconds) <= 60 ? 2 : 0, reset: now + 12 * hour,
    });
  });
}

test("older usage fills only the same week", () => {
  const { now, s, a, read, end } = setup();
  read(now - 1000).meters!.weekly!.utilization = 1;
  a.quota!.signals = { [p+"7d-reset"]: end(12) };
  expect(drainRank(s,a,now).rank).toBe(2);
  a.quota!.signals[p+"7d-reset"] = end(13);
  expect(drainRank(s,a,now).rank).toBe(0);
  expect(drainRank(s,a,now + 1).reset).toBe(now + 13 * hour);
  read(now + 1);
  expect(drainRank(s,a,now + 1).reset).toBe(now + 12 * hour);
  a.quota!.signals = {};
  read(now - 1000);
  expect(drainRank(s,a,now).reset).toBe(now + 12 * hour);
});
