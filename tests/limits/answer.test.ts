import { expect, setSystemTime, spyOn, test } from "bun:test";
import { createHandler } from "../../src/dashboard/server";
import { defaults } from "../../src/fable/core";
import { labelHash } from "../../src/lib/hash";
import { limitsAnswer } from "../../src/limits/answer";
import { sessionsSQL } from "../../src/limits/earlier";
import { DAY, H } from "../../src/limits/project";
import type { limit } from "../../src/limits/history";

test("failed warmup retries on the first request, with Grok allowances and the All models block", async () => {
  let calls = 0;
  const read = Date.now()-H, reset = Date.now()+H, credential = labelHash("fixture-index");
  const handler = createHandler({ averageWeek: false,
    logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state", warmLimits: true,
    hub: { observations: async () => [{ id: "fixture-id", auth_index: "fixture-index" }] } as any,
    vendorSnapshot: async () => ({ vendors: { cursor: { observed_at: new Date(read).toISOString(), windows: [
      { id: "apiPercentUsed", pct: 65, resets_at: new Date(reset).toISOString() }
    ] } } }) as any,
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      if (++calls <= 3) throw Error("warmup failed");
      return (sql.includes("proxy_usage") ? ["weekly","fable"].map((meter,i) =>
        ({ credential, meter, at: Date.now()-H, reset: reset+i*H, u: i ? .25 : 1 })) :
        sql.includes("vendor_usage") ? [{ vendor: "cursor", at: read, reset, pct: 65 }] : []) as T[];
    } }
  });
  await Bun.sleep(2);
  const response = await handler(new Request("https://example.test/api/limits", { headers: { "Tailscale-User-Login": "viewer" } }));
  const { cards } = await response.json() as any;
  expect(calls).toBe(6);
  expect(cards[2].extra).toEqual([{ label: "Other models", left: 35, reset }]);
  expect(cards[0].limits[1].each[0].blocked_by).toBe("all");
  expect(cards[0].limits[1].future.slice(0,3).map((p: number[]) => p[1])).toEqual([0,0,75]);
});

test("limits serves the kept answer during a hung refresh and after failure", async () => {
  let calls = 0, hang = false;
  const pending = Promise.withResolvers<void>();
  const handler = createHandler({ averageWeek: false,
    logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
    hub: { observations: async () => [] } as any,
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      calls++;
      expect(sql).toContain("max_threads=2");
      if (hang) await pending.promise;
      return (sql.includes("vendor_usage") ? [
        { vendor: "codex", window: "7d", at: Date.now()-10000, pct: 34, reset: Date.now()+3600000 }
      ] : []) as T[];
    } }
  });
  const get = (refresh = false) => handler(new Request("https://example.test/api/limits", {
    headers: { "Tailscale-User-Login": "viewer", "X-Tokenlayer-Refresh": refresh ? "1" : "0" }
  }));
  const first = await get();
  expect(first.status).toBe(200);
  const saved = await first.json() as any;
  expect(saved.cards[1].limits[0].left).toBe(66);
  expect(saved.cards[0].limits[0].left).toBeNull();
  const initial = calls;
  hang = true;
  expect(await (await get()).json()).toEqual(saved);
  expect(calls).toBe(initial);
  expect(await (await get(true)).json()).toEqual(saved);
  const running = calls;
  expect(running).toBeGreaterThan(initial);
  expect(await (await get(true)).json()).toEqual(saved);
  expect(calls).toBe(running);
  pending.reject(new Error("fixture unavailable"));
  await Bun.sleep(1);
  const stale = await (await get()).json() as any;
  expect(stale.at).toBe(saved.at);
  expect(stale.cards[1].limits).toEqual(saved.cards[1].limits);
  expect(stale.cards[1].stale_since).toBeNumber();
});

for (const failed of ["hub","proxy_usage","vendor_usage","session_events"]) {
  test("keeps just the affected cards on loss of " + failed, async () => {
    let down = false, calls = 0;
    const credential = labelHash("index");
    const handler = createHandler({ averageWeek: false,
      logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
      warmLimits: true,
      hub: { observations: async () => {
        if (down && failed === "hub") throw Error("offline");
        return [{ id: "fixture", auth_index: "index" }];
      } } as any,
      ch: { async queryJSON<T>(sql: string): Promise<T[]> {
        calls++;
        if (down && sql.includes(failed)) throw Error("offline");
        const sample = { at: Date.now()-100, reset: Date.now()+H, pct: down ? 60 : 40 };
        return (sql.includes("proxy_usage") ? [{ ...sample, credential, meter: "weekly", u: down ? .6 : .4 }] :
          sql.includes("vendor_usage") ? ["codex","cursor","antigravity-gemini-weekly"].map(vendor => ({ ...sample, vendor })) :
          [sample]) as T[];
      } }
    });
    const get = async (refresh = false) => (await handler(new Request("https://example.test/api/limits", {
      headers: { "Tailscale-User-Login": "viewer", "X-Tokenlayer-Refresh": refresh ? "1" : "0" }
    }))).json() as Promise<any>;
    await Bun.sleep(2);
    expect(calls).toBe(3);
    const before = await get();
    down = true;
    await get(true);
    await Bun.sleep(2);
    const after = await get();
    for (const [i,card] of after.cards.entries()) {
      const stale = failed === "vendor_usage" ? i > 0 : failed !== "session_events" && i === 0;
      expect(card.stale_since !== null).toBe(stale);
      if (stale) expect(card.limits).toEqual(before.cards[i].limits);
      else expect(card.limits[0].left).toBe(40);
    }
  });
}

test("closed hours survive refresh, Fable has its own reading, one failed source leaves other cards intact", async () => {
  // An hour closes ten minutes after its end.
  const start = Math.floor((Date.now() - H / 6) / H) * H, queries: string[] = [];
  const credential = labelHash("fixture-index");
  const handler = createHandler({ averageWeek: false,
    logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
    hub: { observations: async () => [{ id: "fixture-id", auth_index: "fixture-index" }] } as any,
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      queries.push(sql);
      if (sql.includes("vendor_usage")) throw Error("fixture");
      if (!sql.includes("proxy_usage") || queries.length > 3) return [];
      return ["weekly","fable"].map((meter,i) => ({
        credential, meter, at: start-H, reset: start+5*H, u: i ? .25 : .5
      })) as T[];
    } }
  });
  const get = async (refresh = false) => (await handler(new Request("https://example.test/api/limits", {
    headers: { "Tailscale-User-Login": "viewer", "X-Tokenlayer-Refresh": refresh ? "1" : "0" }
  }))).json() as Promise<any>;
  const first = await get();
  expect(JSON.stringify(first)).not.toContain("fixture-");
  expect(first.cards[0].limits[0].each[0].account).toBe(credential);
  expect(first.cards[2].limits[0].left).toBeNull();
  await get(true);
  await Bun.sleep(1);
  const refreshed = await get();
  expect(queries).toHaveLength(6);
  expect(queries[3]).toContain("fromUnixTimestamp64Milli(" + start + ")");
  expect(refreshed.cards[0].limits.map((l: any) => l.left)).toEqual([50,75]);
});

function fixture() {
  const start = Date.now(), credential = labelHash("test");
  let phase = 0;
  const handler = createHandler({
    logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
    events: ".local/no-limits-events",
    hub: { observations: async () => [{ id: "a", auth_index: "test" }] } as any,
    vendorSnapshot: async () => {
      if (phase === 2) return new Promise<never>(() => {});
      if (phase) return { error: "offline" };
      return { vendors: { cursor: { observed_at: new Date(start-H).toISOString(), windows: [{ id: "apiPercentUsed", pct: 55 }] } } } as any;
    },
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      if (sql.includes("session_events")) {
        if (phase) throw Error("offline");
        return [{ at: start-H, pct: 50 }] as T[];
      }
      if (sql.includes("vendor_usage")) return [{ vendor: "codex", at: start-2*H, reset: start+H, pct: 20 }, { vendor: "cursor", at: start-H, pct: 55 },
        ...(phase ? [{ vendor: "codex", at: start-100, reset: start+H, pct: 40 }] : [])] as T[];
      const from = Number(sql.match(/ts >= fromUnixTimestamp64Milli\((\d+)/)?.[1]);
      return [{ credential, meter: "weekly", u: 1, at: start-190*H, reset: start-48*H }]
        .filter(r => r.at >= from) as T[];
    } }
  });
  return async (next = 0) => {
    phase = next;
    const res = await handler(new Request("https://example.test/api/limits", {
      headers: { "Tailscale-User-Login": "viewer", "X-Tokenlayer-Refresh": next ? "1" : "0" }
    }));
    return (await res.json() as any).cards;
  };
}
test("a silent Claude account has a pre-week anchor and refill in view", async () => {
  const weekly = (await fixture()())[0].limits[0];
  expect(weekly.left).toBe(100);
  expect(weekly.past_resets[0].gain).toBe(100);
});
test("fresh vendor readings join kept sessions during an outage", async () => {
  const read = fixture();
  const before = (await read())[1].limits[0];
  await read(1);
  await Bun.sleep(5);
  const after = (await read())[1].limits[0];
  expect(after.read_at).toBeGreaterThan(before.read_at);
  expect(after.left).toBe(50);
});
for (const phase of [1,2]) test("Grok keeps extras on snapshot " + (phase === 1 ? "error" : "timeout"), async () => {
  const read = fixture(), old = (await read())[2];
  await read(phase);
  await Bun.sleep(phase === 1 ? 5 : 750);
  const current = (await read())[2];
  expect(old.extra).toHaveLength(1);
  expect(current.extra).toEqual(old.extra);
  expect(current.stale_since).toBeNumber();
});

const viewer = (refresh: boolean) => new Request("https://example.test/api/limits", {
  headers: { "Tailscale-User-Login": "viewer", "X-Tokenlayer-Refresh": refresh ? "1" : "0" }
});
/** A forced read, and the answer that was worked out for it. */
async function renewed(handler: (r: Request) => Promise<Response>) {
  await handler(viewer(true));
  await Bun.sleep(5);
  return (await (await handler(viewer(false))).json() as any).cards;
}

// At 00:10 UTC the average week also reads the newly closed day.
const midnight = () => Math.floor(Date.now() / DAY) * DAY;
const afternoon = () => midnight() + 13 * H;

type CodexRow = { vendor: string; window: string | null; at: number; pct: number; reset: number };
type Session = { machine: string; at: number; pct: number };
function codexReadings(vendors: CodexRow[], sessions: Session[], average = false) {
  return limitsAnswer({ async queryJSON<T>(sql: string): Promise<T[]> {
    if (sql.includes("proxy_usage")) return [];
    if (sql.includes("min(observed_at)")) return [{ id: "codex", at: vendors[0]!.at }] as T[];
    const [from, until] = [...sql.matchAll(/fromUnixTimestamp64Milli\((\d+)\)/g)].map(m => Number(m[1]));
    const rows = sql.includes("session_events") ? sessions : vendors;
    return rows.filter(r => r.at >= from! && r.at < until!) as T[];
  } }, { observations: async () => [], ranks: () => new Map(), state: defaults, model: "fixture",
    quota: () => { throw Error("No Claude accounts"); } }, false, average);
}

test("Codex sessions retain each Mac's latest weekly reading per minute", () => {
  const sql = sessionsSQL(0, 1);
  expect(sql.split(" FROM ")[0]).toMatch(/\bmachine\b/);
  expect(sql).toMatch(/GROUP BY [^\n]*\bmachine\b/);
  expect(sql).toContain("codex_primary_minutes = 10080");
});

for (const window of ["5h", "7d"]) {
  const split = window === "7d", machine = split ? "m1" : "m4";
  const name = split ? "M4 when M1 has its own weekly series" : "a five-hour meter";
  const meters = (at: number, reset: number, pct: number) => [
    { vendor: "codex", at, window, pct, reset },
    ...(split ? [{ vendor: "codex-m1", at, window, pct: 90, reset }] : [])
  ];
  test("Codex sessions cannot lower " + name, async () => {
    const now = Date.now(), at = now - 3 * 60_000, reset = now + 2 * H;
    const read = codexReadings(meters(at, reset, 20), [{ machine, at: now - 60_000, pct: 90 }]);
    const line = (await read()).cards[1]!.limits[0]!;
    expect(line.left).toBe(80);
    expect(line.read_at).toBe(at);
    expect(line.each[0]!.reset).toBe(reset);
  });

  test("Codex sessions leave earlier readings and the average alone for " + name, async () => {
    const end = midnight(), before = end - DAY, hours = split ? 168 : 5;
    const vendors: CodexRow[] = [], sessions: Session[] = [];
    for (let i = 0; i < 2 * 168; i++) {
      const at = end - 14 * DAY + i * H;
      vendors.push(...meters(at, at + (hours - i % hours) * H, 0));
      sessions.push({ machine, at: at + 2 * 60_000, pct: 90 });
    }
    vendors.push(...meters(afternoon() - 60_000, afternoon() + H, 20));
    try {
      setSystemTime(afternoon());
      const read = codexReadings(vendors, sessions, true);
      await read();
      await Bun.sleep(0); // let the in-memory closed-day reads and the next build finish
      const average = (await read()).cards[1]!.limits[0]!.average;
      const past = (await read.earlier(before)).cards[1]!.limits[0]!.past!;
      expect([Math.min(...past.flatMap(s => s.pts.map(p => p[1]))), average?.weeks, average?.per_h]).toEqual([100, 2, 0]);
    } finally { setSystemTime(); }
  });
}

test("Codex sessions keep the last compatible reading of a minute, including old transfers", async () => {
  const at = Math.floor(Date.now() / 60_000) * 60_000 - 60_000;
  const sessions = [{ machine: "m4", at, pct: 30 }, { machine: "m1", at: at + 1000, pct: 40 }];
  const row = { vendor: "codex", at: at - 2 * 60_000, pct: 20, reset: at + 2 * H, window: "7d" };
  for (const window of ["7d", "weekly", null]) {
    const read = codexReadings([{ ...row, window }], sessions);
    expect((await read()).cards[1]!.limits[0]!.left).toBe(60);
  }
  const split = codexReadings([row, { ...row, vendor: "codex-m1" }], sessions);
  expect((await split()).cards[1]!.limits[0]!.left).toBe(70);
  const shared = codexReadings([row], [{ machine: "m4", at, pct: 50 }, sessions[1]!]);
  expect((await shared()).cards[1]!.limits[0]!.left).toBe(60);
});

async function lateReading(hour: number) {
  const asked: number[] = [];
  const rows = [{ vendor: "antigravity-gemini-weekly", window: "7d", at: hour - 2*H, pct: 20, reset: hour + 50*H }];
  const handler = createHandler({
    logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
    hub: { observations: async () => [] } as any,
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      if (!sql.includes("vendor_usage")) return [];
      const from = Number(sql.match(/observed_at >= fromUnixTimestamp64Milli\((\d+)/)![1]);
      asked.push((from - hour) / H);
      return rows.filter(r => r.at >= from) as T[];
    } }
  });
  const left = async (at: number) => { setSystemTime(hour + at); return (await renewed(handler))[3].limits[0].left; };
  try {
    expect(await left(-30_000)).toBe(80);
    expect(await left(1000)).toBe(80); // agy read at 12:59:59, a build runs at 13:00:01, and only then the row arrives
    rows.push({ ...rows[0]!, at: hour - 1000, pct: 45 });
    expect(await left(61_000)).toBe(55);
    // Until ten past from the start of the hour before, then from the full hour. The late row stays.
    asked.length = 0;
    for (const minutes of [9, 11, 12]) expect(await left(minutes * 60_000)).toBe(55);
    return asked;
  } finally { setSystemTime(); }
}

test("a reading made just before the full hour and stored after it is not lost; the hour closes ten minutes late", async () => {
  expect(await lateReading(afternoon())).toEqual([-1, -1, -168, 0]);
});

test("at ten past midnight the hour and the UTC day both close without losing the late reading", async () => {
  expect(await lateReading(midnight())).toEqual([-1, -1, -168, -96, 0, 0]);
});

test("unmatched M1 readings stay separate through snapshot loss and M4 return", async () => {
  const now = Date.now(), old = now - H, local = now - 5*60_000, reset = now + H;
  let phase = 0;
  const handler = createHandler({
    logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
    hub: { observations: async () => [] } as any,
    vendorSnapshot: async () => {
      if (phase === 1) return { error: "offline" };
      const remote = phase === 2;
      const row = { observed_at: new Date(remote ? now : local).toISOString(),
        account_handle: remote ? "a".repeat(32) : undefined };
      return { series: remote ? {} : { codex: "codex-m1", cursor: "cursor-m1" },
        vendors: { codex: row, cursor: { ...row, windows: [{ id: "apiPercentUsed", pct: remote ? 15 : 55 }] } } } as any;
    },
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      if (sql.includes("session_events")) return [{ at: now - 60_000, pct: 80 }] as T[];
      if (!sql.includes("vendor_usage")) return [];
      return ["codex","cursor"].flatMap(vendor => [
        { vendor, at: old, pct: 40, reset },
        ...(phase >= 0 ? [{ vendor: vendor + "-m1", at: local, pct: 25, reset }] : []),
        ...(phase === 2 ? [{ vendor, at: now, pct: 85, reset }] : [])
      ]) as T[];
    } }
  });
  phase = -1;
  const waiting = await renewed(handler);
  expect(waiting[2].limits[0].left).toBe(60);
  expect(waiting[2].extra).toEqual([]);
  for (phase = 0; phase < 3; phase++) {
    const cards = await renewed(handler);
    for (const card of cards.slice(1,3)) {
      const line = card.limits[0];
      expect(line.left).toBe(phase === 2 ? 15 : 75);
      expect(line.past.flatMap((s: any) => s.pts.map(([t]: number[]) => t))).not.toContain(phase === 2 ? local : old);
      expect(card.who[card.provider]?.handle).toBe(phase === 2 ? "a".repeat(32) : undefined);
    }
    expect(cards[2].extra[0]?.left).toBe(phase === 2 ? 85 : 45);
  }
});

test("hourly reads retry after failure and recover late vendor and Claude rows with a silent account", async () => {
  const hour = Math.floor(Date.now()/H)*H, reset = hour + 40*H;
  let late = false, fail = false;
  const handler = createHandler({
    logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
    hub: { observations: async () => ["active","silent"].map(id => ({ id, auth_index: id })) } as any,
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      const from = Number(sql.match(/>= fromUnixTimestamp64Milli\((\d+)/)![1]);
      if (fail && from < hour - H) throw Error("offline");
      const samples = [{ at: hour - 4*H, pct: 20 }, ...(late ? [{ at: hour - 2*H, pct: 50 }] : [])];
      const rows = sql.includes("proxy_usage") ? [
        { credential: labelHash("silent"), meter: "weekly", at: hour - 190*H, u: 1, reset: hour - 48*H },
        ...samples.map(({ at, pct }) => ({ credential: labelHash("active"), meter: "weekly", at, u: pct/100, reset }))
      ] : sql.includes("vendor_usage") ? samples.map(r => ({ ...r, vendor: "cursor", reset })) : [];
      return rows.filter(r => r.at >= from) as T[];
    } }
  });
  const levels = (cards: any[]) => [cards[0].limits[0].left, cards[2].limits[0].left];
  try {
    setSystemTime(hour + H/4);
    expect(levels(await renewed(handler))).toEqual([180,80]);
    late = true;
    expect(levels(await renewed(handler))).toEqual([180,80]);
    setSystemTime(hour + H + H/4);
    fail = true;
    const fallback = await renewed(handler);
    expect(levels(fallback)).toEqual([180,80]);
    expect(fallback[2].stale_since).toBeNull();
    fail = false;
    setSystemTime(hour + H + H/3);
    expect(levels(await renewed(handler))).toEqual([150,50]);
    expect(levels(await renewed(handler))).toEqual([150,50]);
  } finally { setSystemTime(); }
});

test("busy hour keeps all cards current and retries each failed week every five minutes", async () => {
  const hour = afternoon(), reset = hour + 40*H;
  let minute = 9;
  const attempts: number[] = [], stale: number[] = [], levels: number[] = [];
  const handler = createHandler({
    logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
    hub: { observations: async () => [] } as any,
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      const from = Number(sql.match(/>= fromUnixTimestamp64Milli\((\d+)/)![1]);
      if (minute > 9 && Date.now() - from > 24*H) {
        attempts.push(minute);
        if (minute < 50) throw Error("busy");
      }
      if (sql.includes("session_events")) return [{ at: Date.now(), pct: minute }] as T[];
      if (!sql.includes("vendor_usage")) return [];
      return [{ vendor: "codex", at: hour - H/2, pct: 1, reset },
        ...(minute > 9 ? [{ vendor: "cursor", at: hour - 3*H, pct: 30, reset }] : [])
      ].filter(r => r.at >= from) as T[];
    } }
  });
  try {
    for (; minute <= 50; minute++) {
      setSystemTime(hour + minute*60_000);
      const cards = await renewed(handler);
      if (cards.some((c: any) => c.stale_since !== null)) stale.push(minute);
      levels.push(cards[1].limits[0].left);
      expect(cards[2].limits[0].left).toBe(minute < 50 ? null : 70);
    }
    expect(stale.length).toBe(0);
    expect(levels).toEqual(Array.from({ length: 42 }, (_,i) => 91-i));
    expect(attempts).toEqual([10,15,20,25,30,35,40,45,50].flatMap(m => [m,m,m]));
  } finally { setSystemTime(); }
});

for (const [tail, week] of [[6,12], [8,20], [8,2], [6,0], [0,3], [1,4]]) {
  test(`warm read with tail ${tail}s and week ${week}s (zero fails immediately)`, async () => {
    const hour = Math.floor(Date.now()/H)*H, jobs = new Map<number, (() => void)[]>();
    let second = 0, minute = 9, cancelled = 0, stale = 0;
    const schedule = (delay: number, run: () => void) => {
      const at = second + delay;
      jobs.set(at, [...jobs.get(at) ?? [], run]);
    };
    const limits: string[][] = [];
    const timer = spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      const control = new AbortController();
      schedule(ms/1000, () => control.abort());
      return control.signal;
    });
    try {
      const handler = createHandler({ averageWeek: false,
        logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
        hub: { observations: async () => [] } as any,
        ch: { async queryJSON<T>(sql: string, options?: AbortSignal | { signal?: AbortSignal }): Promise<T[]> {
          if (minute === 9) return [];
          const wide = Number(sql.match(/>= fromUnixTimestamp64Milli\((\d+)/)![1]) < hour - H;
          if (wide) limits.push(sql.match(/max_execution_time=\d+/g) ?? []);
          const delay = wide ? week : tail;
          if (!delay) throw Error("busy");
          const signal = options instanceof AbortSignal ? options : options?.signal;
          const vendor = sql.includes("vendor_usage");
          if (vendor && !wide) signal?.addEventListener("abort", () => { if (second < 10) cancelled++; });
          const row = { vendor: "cursor", at: Date.now(), pct: wide ? 50 : minute };
          return new Promise(resolve => schedule(delay, () => resolve(vendor ? [row] as T[] : [])));
        } }
      });
      setSystemTime(hour + minute*60_000);
      await handler(viewer(true));
      const count = week > 5 ? 20 : 1;
      for (minute = 10; minute < 10 + count; minute++) {
        second = 0;
        jobs.clear();
        setSystemTime(hour + minute*60_000);
        await handler(viewer(true));
        const deadline = week && week < tail ? week : 10;
        for (second = 1; second <= deadline; second++) {
          for (const run of jobs.get(second) ?? []) run();
          await Bun.sleep(0);
        }
        const card = (await (await handler(viewer(false))).json() as any).cards[2];
        if (card.stale_since !== null) stale++;
        else expect(card.limits[0].left).toBe(week && week <= 5 ? 50 : 100-minute);
      }
      expect(stale).toBe(0);
      if (week && week < tail) expect(cancelled).toBe(1);
      expect(limits).toEqual(Array(count === 20 ? 12 : 3).fill(["max_execution_time=5"]));
    } finally { timer.mockRestore(); setSystemTime(); }
  });
}

for (const arrived of [false,true]) test("pending series keeps its own allowances " + (arrived ? "after snapshot loss" : "at a shared timestamp"), async () => {
  const at = Date.now() - 1000;
  let stored = false;
  const handler = createHandler({
    logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
    hub: { observations: async () => [] } as any,
    vendorSnapshot: async () => stored ? { error: "offline" } : { series: { cursor: "cursor-m1" },
      vendors: { cursor: { observed_at: new Date(at).toISOString(), windows: [{ id: "apiPercentUsed", pct: 55 }] } } } as any,
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      return (sql.includes("vendor_usage") ? [{ vendor: stored ? "cursor-m1" : "cursor", at, pct: 25 }] : []) as T[];
    } }
  });
  const waiting = await renewed(handler);
  stored = arrived;
  if (arrived) expect((await renewed(handler))[2].extra[0]?.left).toBe(45);
  else expect(waiting[2].extra).toEqual([]);
});

test("a hung week leaves time for the small read", async () => {
  const hour = Math.floor(Date.now()/H)*H;
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const timer = spyOn(AbortSignal, "timeout").mockImplementation(ms => timeout(ms === 5000 ? 5 : ms));
  const handler = createHandler({
    logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
    hub: { observations: async () => [] } as any,
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      if (!sql.includes("vendor_usage")) return [];
      const from = Number(sql.match(/>= fromUnixTimestamp64Milli\((\d+)/)![1]);
      if (Date.now() > hour && from < hour - H) return new Promise<never>(() => {});
      return [{ vendor: "cursor", at: Date.now(), pct: Date.now() > hour ? 40 : 10 }] as T[];
    } }
  });
  try {
    setSystemTime(hour - H/2);
    expect((await renewed(handler))[2].limits[0].left).toBe(90);
    setSystemTime(hour + H/4);
    await handler(viewer(true));
    await Bun.sleep(50);
    const response = await handler(viewer(false));
    expect((await response.json() as any).cards[2].limits[0].left).toBe(60);
  } finally { timer.mockRestore(); setSystemTime(); }
});

test("a handle and allowances go only with the reading of their own account, also around a change of account", async () => {
  const start = Date.now(), reset = start + 50*H;
  type Reading = { at: number; pct: number; who: string; other: number };
  const a: Reading = { at: start - 3000, pct: 30, who: "a".repeat(32), other: 11 }, b: Reading = { at: start - 2000, pct: 80, who: "b".repeat(32), other: 77 };
  const c: Reading = { at: start - 1000, pct: 90, who: "c".repeat(32), other: 5 };
  const dashboard = (stored: Reading, shown: Reading | null) => {
    const state = { stored, shown };
    const handler = createHandler({
      logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
      hub: { observations: async () => [] } as any,
      vendorSnapshot: async () => {
        const s = state.shown;
        if (!s) return { error: "offline" } as any;
        const row = { observed_at: new Date(s.at).toISOString(), pct: s.pct, account_handle: s.who };
        return { vendors: { codex: row, cursor: { ...row, windows: [{ id: "apiPercentUsed", pct: s.other }] } } } as any;
      },
      ch: { async queryJSON<T>(sql: string): Promise<T[]> {
        return (sql.includes("vendor_usage") ? ["codex","cursor"].map(vendor => ({ vendor, at: state.stored.at, pct: state.stored.pct, reset })) : []) as T[];
      } }
    });
    /** Per card: what is left, whose handle, and which allowance. */
    const read = async () => { const cards = await renewed(handler);
      return [cards[1], cards[2]].map(card => [card.limits[0].left, card.who[card.provider]?.handle?.[0] ?? null, card.extra[0]?.left ?? null]); };
    return { state, read };
  };
  const d = dashboard(a, a);
  expect(await d.read()).toEqual([[70, "a", null], [70, "a", 89]]);
  d.state.shown = b; // the vendor account changed: the snapshot knows it, the store does not yet
  expect(await d.read()).toEqual([[70, "a", null], [70, "a", 89]]);
  d.state.stored = b;
  expect(await d.read()).toEqual([[20, "b", null], [20, "b", 23]]);
  d.state.shown = null; // the other way round: a new reading is stored, and the snapshot fails
  expect(await d.read()).toEqual([[20, "b", null], [20, "b", 23]]);
  d.state.stored = c;
  expect(await d.read()).toEqual([[10, null, null], [10, null, null]]);
  // Never seen together with its reading: nothing is guessed.
  expect(await dashboard(a, b).read()).toEqual([[70, null, null], [70, null, null]]);
});

async function vendorForecast(vendor: "codex" | "cursor", window: string | null, reset: number | null,
  readings: { at: number; pct: number }[]) {
  const empty = async () => [];
  const handler = createHandler({ averageWeek: false,
    logins: ["viewer"], origin: "https://example.test", secret: "fixture", path: ".local/no-state",
    hub: { observations: empty, catalog: empty, registry: empty, patch: async () => { throw Error("unexpected write"); } },
    ch: { async queryJSON<T>(sql: string): Promise<T[]> {
      return sql.includes("vendor_usage") ? readings.map(r => ({ ...r, vendor, window, reset })) as T[] : [];
    } }
  });
  const response = await handler(viewer(false));
  const { cards } = await response.json() as { cards: { provider: string; limits: ReturnType<typeof limit>[] }[] };
  return cards.find(c => c.provider === (vendor === "cursor" ? "grok" : "codex"))!.limits[0]!;
}

test("vendor forecast keeps a 30d Cursor allowance empty after hour 124", async () => {
  const now = Date.now(), reset = now + DAY;
  const line = await vendorForecast("cursor", "30d", reset, [{ at: now - 10*H, pct: 30 }, { at: now, pct: 40 }]);
  expect(line.left).toBe(60);
  expect(line.burn?.per_h).toBe(1);
  expect(line.empty_at).toBe(now + 124*H);
  expect(line.resets.map(r => (r.t - now) / H)).toEqual([24]);
  expect(line.future.at(-1)![0]).toBeGreaterThanOrEqual(now + 240*H);
  expect(line.future.filter(([t, left]) => t >= now + 124*H && left > 0)).toEqual([]);
});

for (const [window, hours] of [["5h", 5], ["90m", 1.5], ["8d", 192], ["43199m", 43199 / 60],
  ["7d", 168], ["weekly", 168], ["session", 168], ["0m", 168], [null, 168]] as const) {
  test("vendor forecast spaces Codex resets for " + window, async () => {
    const now = Date.now();
    const line = await vendorForecast("codex", window, now + H, [{ at: now, pct: 40 }]);
    expect(line.resets).toHaveLength(1 + Math.floor(239 / hours));
    expect(line.resets.slice(0, 3).map(r => (r.t - now) / H)).toEqual([1, 1 + hours, 1 + 2*hours].filter(t => t <= 240));
  });
}

test("vendor forecast advances a passed deadline by whole periods and leaves a missing deadline unknown", async () => {
  const now = Date.now(), readings = [{ at: now - 12*H, pct: 40 }];
  const missing = await vendorForecast("cursor", "5h", null, readings);
  expect(missing.each[0]!.reset).toBeNull();
  expect(missing.resets).toEqual([]);
  const line = await vendorForecast("cursor", "5h", now - 11*H, readings);
  expect(line.each[0]!.reset).toBe(now + 4*H);
  expect(line.resets[0]!.t).toBe(now + 4*H);
});
