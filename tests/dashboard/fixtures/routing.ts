// An invented hub, its log and its requests for the Claude routing page, one scene per state of the design, served by the
// real handler: its own readers, the controller's own plan and the forecast run; only the hub, the store and the names are
// made up. An account's readings fall only while the store has requests of it, as in life. The sizes are always the same
// for the same `now`; tests/integration/routing-page.it.test.ts holds the real SQL to a real store.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { page } from "../../../src/dashboard/page";
import { bucketIndex, spanBuckets, TOKEN_SPANS, type TokenSpan } from "../../../src/dashboard/overview";
import { createHandler } from "../../../src/dashboard/server";
import { labelHash } from "../../../src/lib/hash";
import { plan, type Fields, type Observation, type State } from "../../../src/fable/core";
import { models, observed, state as baseState } from "../../fable/fixtures";
import { SATURDAY } from "./limits";

export { SATURDAY };
const MIN = 60_000, H = 60 * MIN, DAY = 24 * H, WEEK = 7 * DAY;
export const [FABLE, OPUS, SONNET] = models as [string, string, string];
type Id = "a" | "b" | "c";
/** Hours from now, from when to when the account served. */
type Turns = [from: number, until: number][];
type Account = { left: number; reset: number; fable: number; before: number; serves: Turns; five?: number; unread?: boolean; off?: "disabled" | "signed-out"; pause?: number; opusPause?: number };
/** `loose`: requests that name no account of the hub, some without any name and some of one that is gone. */
type Scene = { accounts: Partial<Record<Id, Account>>; loose?: Turns; order?: "off" | "split"; silent?: boolean; changing?: boolean; pending?: boolean; affinity?: boolean; since?: number; quiet?: boolean };
const LONG: Turns = [[-960, -872], [-790, -704], [-622, -536], [-454, -368], [-286, -204]], OTHER: Turns = [[-872, -790], [-704, -622], [-536, -454], [-368, -286], [-204, -78]];
const north: Account = { left: 24, reset: 31.3, fable: 41, before: 9, serves: [...LONG, [-78, -53], [-47.5, -30], [-27, 0]] };
const south: Account = { left: 96, reset: 107, fable: 98, before: 0, serves: [...OTHER, [-30, -27]] };
export const SCENES = {
  /** north serves; it runs out before its week ends, then south takes over. */
  usual: { accounts: { a: north, b: south } },
  /** north ran out five hours ago; south serves. */
  first: { accounts: { a: { ...north, left: 0, fable: 18, serves: [...LONG, [-78, -53], [-47.5, -30], [-27, -5]] }, b: { ...south, left: 88, serves: [...OTHER, [-30, -27], [-5, 0]] } } },
  empty: { accounts: { a: { ...north, left: 0, reset: 11, serves: [...LONG, [-100, -61]] }, b: { ...south, left: 0, reset: 59, fable: 12, serves: [...OTHER, [-61, -2]] } } },
  /** Both are empty, and north is back in 37 minutes. */
  soon: { accounts: { a: { ...north, left: 0, reset: 37 / 60, serves: [...LONG, [-100, -1]] }, b: { ...south, left: 0, reset: 59, fable: 12, serves: [[-0.9, -0.5]] } } },
  /** The last twenty minutes of two days without anyone. */
  ending: { accounts: { a: { ...north, left: 0, reset: 20 / 60, serves: [...LONG, [-100, -61]] }, b: { ...south, left: 0, reset: 59, fable: 12, serves: [...OTHER, [-61, -48]] } } },
  /** north serves the last of its week; south is empty for two days more, so nobody can serve in between. */
  later: { accounts: { a: { ...north, left: 6, reset: 80 }, b: { ...south, left: 0, reset: 46, fable: 12 } } },
  one: { accounts: { a: north } },
  three: { accounts: { a: north, b: south, c: { left: 71, reset: 140, fable: 80, before: 40, serves: [] } } },
  off: { accounts: { a: north, b: south }, order: "off" },
  split: { accounts: { a: north, b: { ...south, serves: [...OTHER, [-30, 0]] } }, order: "split" },
  /** south's week ends first now, so new work goes there, and north's threads run on: south has not been asked yet. */
  still: { accounts: { a: { ...north, reset: 120 }, b: south } },
  /** The same a little later: both are asked. */
  both: { accounts: { a: { ...north, reset: 120 }, b: { ...south, serves: [...OTHER, [-30, -27], [-0.5, 0]] } } },
  /** Nobody has asked for an hour. */
  idle: { accounts: { a: { ...north, serves: [...LONG, [-78, -53], [-47.5, -30], [-27, -1]] }, b: south } },
  /** The last requests name no account, and neither do some of two days ago. */
  loose: { accounts: { a: { ...north, serves: [...LONG, [-78, -53], [-47.5, -30], [-27, -1]] }, b: south }, loose: [[-52, -50], [-0.4, 0]] },
  silent: { accounts: { a: north, b: south }, silent: true },
  /** Nobody has read south's week yet. */
  unread: { accounts: { a: north, b: { ...south, unread: true } } },
  /** The hub pauses north for three hours; south serves. */
  paused: { accounts: { a: { ...north, pause: 3 }, b: { ...south, serves: [...OTHER, [-30, -27], [-0.2, 0]] } } },
  /** The five-hour limit of north is used up. */
  five: { accounts: { a: { ...north, five: 2.5 }, b: { ...south, serves: [...OTHER, [-30, -27], [-0.2, 0]] } } },
  /** north is empty for the week, and the five-hour limit of south is used up: nobody serves for two hours and a half. */
  emptyFive: { accounts: { a: { ...north, left: 0, serves: [...LONG, [-78, -53], [-47.5, -30], [-27, -5]] }, b: { ...south, five: 2.5, serves: [...OTHER, [-30, -27], [-5, -0.2]] } } },
  /** north has no Fable left, so Fable goes to south and the rest stays. */
  fable: { accounts: { a: { ...north, fable: 0 }, b: { ...south, serves: [...OTHER, [-30, -27], [-8, 0]] } } },
  signedOut: { accounts: { a: north, b: { ...south, off: "signed-out" } } },
  disabled: { accounts: { a: north, b: { ...south, off: "disabled" } } },
  /** The plan was written and the hub still reads back the order before it. */
  changing: { accounts: { a: north, b: south }, changing: true },
  /** Off was asked for, and the hub still has the order. */
  pending: { accounts: { a: north, b: south }, pending: true },
  affinity: { accounts: { a: north, b: south }, affinity: true },
  /** The hub has been keeping records for thirty hours. */
  young: { accounts: { a: north, b: south }, since: 30 },
  /** No request at all, ever. */
  quiet: { accounts: { a: north, b: south }, quiet: true },
} satisfies Record<string, Scene>;
export type SceneName = keyof typeof SCENES;
export const EMAILS = { a: "one@north.example", b: "two@south.example", c: "three@west.example" };

const dice = (seed: number) => { seed = Math.imul(seed ^ seed >>> 15, seed | 1); seed ^= seed + Math.imul(seed ^ seed >>> 7, seed | 61); return ((seed ^ seed >>> 14) >>> 0) / 2 ** 32; };
const clockOf = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hourCycle: "h23", hour: "numeric" });
/** Work in an hour: busy by day, quiet by night. */
const busy = (hour: number) => { const h = Number(clockOf.format(hour)); return (h < 7 ? 0.25 : h < 9 ? 0.6 : h < 19 ? 1.2 : 0.9) * (0.7 + dice(hour / H) * 0.6); };
const sql = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " ");

export const THREADS = [
  { id: "11111111-aaaa-4aaa-8aaa-111111111111", title: "Harbour lead: tide tables", mac: "m1", project: "harbour", tokens: 21e6, fam: [13e6, 4e6, 2e6, 1e6, 1e6], on: ["a", "b"] },
  { id: "22222222-bbbb-4bbb-8bbb-222222222222", title: "A very long thread title that keeps going well past the width of its column so it has to be cut short", mac: "m1", project: "harbour", tokens: 15e6, fam: [0, 15e6, 0, 0, 0], on: ["a"] },
  { id: "33333333-cccc-4ccc-8ccc-333333333333", title: "Lighthouse lamp, second try", mac: "m4", project: "lighthouse", tokens: 9e6, fam: [9e6, 0, 0, 0, 0], on: ["a"] },
  { id: "44444444-dddd-4ddd-8ddd-444444444444", title: null, mac: "m4", project: "ferry", tokens: 5e6, fam: [0, 3e6, 2e6, 0, 0], on: ["a"] },
  { id: "55555555-eeee-4eee-8eee-555555555555", title: "Rope inventory", mac: "m1", project: "quay", tokens: 3e6, fam: [0, 0, 3e6, 0, 0], on: ["a"] },
  { id: "66666666-ffff-4fff-8fff-666666666666", title: "Fog horn schedule", mac: "m1", project: "lighthouse", tokens: 1.2e6, fam: [0, 1.2e6, 0, 0, 0], on: ["b"] },
  { id: "", title: null, mac: null, project: null, tokens: 4e5, fam: [0, 0, 4e5, 0, 0], on: ["a"] },
] as const;
export const PROJECTS = [["harbour", 210e6], ["lighthouse", 122e6], ["ferry", 64e6], ["quay", 31e6], ["(other)", 9e6], ["(no folder recorded)", 4e6], ["buoys", 1e6]] as const;
const families = ([fable, opus, sonnet, haiku, other]: readonly number[]) => ({ family_fable_tokens: fable, opus_tokens: opus, sonnet_tokens: sonnet, haiku_tokens: haiku, other_tokens: other });

export type Options = { scene?: SceneName; now?: () => number; origin?: string; page?: typeof page; createHandler?: typeof createHandler;
  /** Runs before each store read, so a test can hold it back or fail it. */
  before?: (sql: string) => void | Promise<void>;
  /** The same for each look at the hub. */
  look?: () => void | Promise<void>; events?: object[] };
/** The dashboard over one scene. `to()` changes the scene: the next read sees the new one. Call `close()` at the end. */
export function routingDashboard(o: Options = {}) {
  const clock = o.now ?? Date.now, dir = mkdtempSync(tmpdir() + "/dash-route-"), path = dir + "/state.json", log = dir + "/events.jsonl";
  const state = { scene: o.scene ?? "usual" as SceneName, asked: [] as string[], patched: [] as { id: string; fields: Partial<Fields> }[], stuck: false };
  const scene = () => SCENES[state.scene] as Scene, iso = (t: number) => new Date(t).toISOString();
  const ids = () => Object.keys(scene().accounts) as Id[];
  let fields: Record<string, Partial<Fields>> = {};

  /** What the account had left at `t`: today's number, and before it what it served since. */
  const use = (turns: Turns, now: number, from: number, until: number) => turns.reduce((sum, [x, y]) => sum + Math.max(0, Math.min(until, now + y * H) - Math.max(from, now + x * H)), 0) / H;
  function levels(a: Account, now: number, depth: number, of: "left" | "fable") {
    const out: { at: number; left: number; reset: number }[] = [];
    for (let at = now - 40_000; at > now - depth; at -= 20 * MIN) {
      const reset = now + a.reset * H, ago = Math.max(0, Math.ceil((reset - WEEK - at) / WEEK)), end = reset - ago * WEEK, floor = ago ? of === "left" ? a.before : 30 : a[of];
      const all = use(a.serves, now, end - WEEK, Math.min(now, end)), rest = use(a.serves, now, at, Math.min(now, end));
      out.push({ at, left: Math.round(all ? 100 - (100 - floor) * (1 - rest / all) : ago ? 100 : floor), reset: end });
    }
    return out.reverse();
  }
  const weeks = (now: number, depth: number) => ids().flatMap((id) => {
    const a = scene().accounts[id]!;
    return a.unread ? [] : (["left", "fable"] as const).flatMap((of) => levels(a, now, depth, of).map((r) => ({ credential: labelHash(id), meter: of === "left" ? "weekly" : "fable", at: r.at, u: (100 - r.left) / 100, reset: r.reset, available: r.at })));
  });

  const look = (): Observation[] => ids().map((id) => {
    const now = clock(), a = scene().accounts[id]!, p = "Anthropic-Ratelimit-Unified-", of = (w: string, left: number, reset: number) => ({ [p + w + "-Utilization"]: String(1 - left / 100), [p + w + "-Status"]: left ? "allowed" : "rejected", [p + w + "-Reset"]: String(Math.round((now + reset * H) / 1000)) });
    const quota = a.unread ? undefined : { observed_at: iso(now - 40_000), signals: { ...of("7d", a.left, a.reset), ...of("7d_oi", a.fable, a.reset), ...(a.five ? of("5h", 0, a.five) : {}) } };
    const later = (h: number) => iso(Math.floor((now + h * H) / 1000) * 1000), wanted = fields[id] ?? {};
    return { ...observed(id), email: EMAILS[id], quota, model_quotas: { [FABLE]: quota },
      ...(a.off === "disabled" ? { disabled: true } : a.off ? { status: "unauthorized", unavailable: true } : {}),
      ...(a.pause ? { next_retry_after: later(a.pause), cooldowns: [{ scope: "credential", retry_at: later(a.pause) }] } : {}),
      ...(wanted.priority == null ? {} : { priority: wanted.priority }) } as Observation;
  });
  const kept = (): State => {
    const s = scene(), base = baseState(), off = s.order === "off", mode = off || s.pending ? "off" : "partition", split = s.order === "split" ? "fable-on-a" : "reset-first";
    const account = (id: Id) => ({ ...(base.baseline.a as object), id, name: id, auth_index: id, email: EMAILS[id] });
    return { ...base, ...(s.affinity ? { reload: { from: "a", to: "b", retryAt: clock() + H, failures: 1 } } : {}), mode, fableSplit: split, fableAccount: EMAILS.a, baseline: Object.fromEntries(ids().map((id) => [id, account(id)])),
      requested: { ...base.requested, mode, fableSplit: split, fableAccount: EMAILS.a },
      resets: { [EMAILS.a]: { left: 2, confirmedByEtan: true, checkedAt: iso(clock() - 2 * MIN) }, [EMAILS.b]: { left: 1, kind: "fable", confirmedByEtan: true, expiresAt: iso(clock() + 40 * DAY), lastUsedAt: iso(clock() - 90 * H) } } } as unknown as State;
  };
  const history = (now: number) => {
    const at = (h: number) => iso(now - h * H), off = scene().order === "off";
    return [
      { op: "op-on", stage: "partition", status: "intent", at: at(141), who: "fixture" }, { op: "op-on", stage: "partition", status: "readback", at: at(140.99), who: "fixture" },
      { op: "op-off-1", id: "a", stage: "off", status: "intent", fields: { excluded_models: null, priority: null }, at: at(53), who: "dashboard" }, { op: "op-off-1", stage: "off", status: "readback", at: at(52.99), who: "dashboard" },
      { op: "op-on-1", stage: "partition", status: "intent", at: at(47.6), who: "dashboard" }, { op: "op-on-1", stage: "partition", status: "readback", at: at(47.59), who: "dashboard" },
      { op: "op-prio", id: "b", stage: "priority", status: "intent", fields: { priority: 100 }, at: at(30) }, { op: "op-prio", id: "b", stage: "priority", status: "readback", catalog: models, priority: 100, at: at(29.99) },
      { op: "op-back", id: "a", stage: "priority", status: "intent", fields: { priority: 100 }, at: at(27) }, { op: "op-back", id: "a", stage: "priority", status: "readback", catalog: models, priority: 100, at: at(26.99) },
      { op: "op-late", id: "b", stage: "priority", status: "intent", fields: { priority: 50 }, at: at(26) },
      { op: "op-reset", account: EMAILS.b, stage: "reset-consumed", count: 1, at: at(90), who: "fixture" }, { op: "op-reset", account: EMAILS.b, stage: "reset-recovery", recovery: "recovered", hint: "", at: at(89.99), who: "fixture" },
      { account: EMAILS.a, stage: "resets-set", left: 2, status: "idempotent-set", at: at(6), who: "fixture" },
      ...(off ? [{ op: "op-off", stage: "off", status: "intent", at: at(3), who: "dashboard" }, { op: "op-off", stage: "off", status: "readback", at: at(2.99), who: "dashboard" }] : []),
    ].sort((x, y) => x.at < y.at ? -1 : 1);
  };
  function to(name: SceneName) {
    state.scene = name;
    const s = kept(), sc = scene(), p = plan({ ...s, mode: sc.order === "off" ? "off" : "partition" }, look());
    fields = p.applied === "ON" ? structuredClone(p.desired) : {};
    if (sc.changing) for (const f of Object.values(fields)) f.priority = f.priority === 100 ? 50 : 100;
    writeFileSync(path, JSON.stringify(s));
    writeFileSync(log, (o.events ?? history(clock())).map((e) => JSON.stringify(e)).join("\n") + "\n");
  }
  to(state.scene);

  const has = (id: string) => models.filter((m) => !(fields[id]?.excluded_models ?? []).includes(m));
  const hub = { registry: async () => [...models], reloadBindings: async () => {}, catalog: async (id: string) => has(id),
    observations: async () => { const seen = look(); await o.look?.(); if (scene().silent) throw Error("Hub unavailable"); return seen; }, // as it was when it was asked, however long it is held
    patch: async (id: string, wanted: Partial<Fields>) => { state.patched.push({ id, fields: wanted }); if (!state.stuck) fields[id] = { ...fields[id], ...wanted }; } };

  /** The accounts' requests, hour by hour. */
  const hours = (now: number, from: number) => ids().flatMap((id) => {
    const out: { id: Id; hour: number; share: number }[] = [];
    for (let hour = Math.floor(from / H) * H; hour <= now; hour += H) {
      const share = scene().quiet || hour < now - (scene().since ?? 1e6) * H ? 0 : use(scene().accounts[id]!.serves, now, hour, Math.min(now, hour + H));
      if (share > 0) out.push({ id, hour, share: share * busy(hour) });
    }
    return out;
  });
  async function queryJSON<T>(text: string): Promise<T[]> {
    state.asked.push(text);
    await o.before?.(text);
    const now = clock(), times = [...text.matchAll(/fromUnixTimestamp64Milli\((\d+)\)/g)].map((m) => Number(m[1])), rows = (list: unknown[]) => list as T[];
    if (/ORDER BY credential, meter, at/.test(text)) return rows(weeks(now, WEEK).filter((r) => r.at >= times[0]!));
    if (text.includes("intDiv(toUnixTimestamp(ts), 300) AS slot")) {
      const out: { credential: string; slot: number; last: number }[] = [];
      const turns = (name: string, all: Turns) => { for (const [x, y] of all)
        for (let slot = Math.floor(Math.max(times[0]!, now + Math.max(x, -(scene().since ?? 1e6)) * H) / 300_000); slot * 300_000 < now + y * H; slot++) out.push({ credential: name, slot, last: Math.floor(Math.min((slot + 1) * 300_000, now + y * H)) - 1 }); };
      if (!scene().quiet) for (const id of ids()) turns(labelHash(id), scene().accounts[id]!.serves);
      (scene().loose ?? []).forEach((turn, i) => turns(i % 2 ? "" : "gone", [turn]));
      return rows(out);
    }
    if (text.includes("AS first, count() AS n")) return rows([scene().quiet ? { first: 0, n: 0 } : { first: now - (scene().since ?? 50 * 24) * H, n: 900 }]);
    if (text.includes("AS errors429")) {
      const span: TokenSpan = text.includes("toStartOfHour(ts)") ? "48h" : text.includes("INTERVAL 6 HOUR") ? "7d" : "30d", starts = spanBuckets(TOKEN_SPANS[span], now), out = new Map<string, any>();
      for (const { id, hour, share } of hours(now, starts[0]!)) for (const [model, part] of [[FABLE, 0.42], [OPUS, 0.33], [SONNET, 0.19], ["claude-haiku-5-5", 0.05], ["mystery-1", 0.01]] as const) {
        const start = starts[bucketIndex(starts, hour)]!, key = id + model + start, was = out.get(key) ?? { credential: labelHash(id), model, hour: sql(start), requests: 0, tokens: 0, errors429: 0 };
        was.tokens += Math.round(9e6 * share * part); was.requests += Math.ceil(80 * share * part); was.errors429 += model === FABLE && share && [-31, -78].includes(Math.round((hour - now) / H)) ? 7 : 0;
        out.set(key, was);
      }
      return rows([...out.values()]);
    }
    if (text.includes("groupUniqArray(credential)")) {
      const day = text.includes("INTERVAL 24 HOUR"), grow = day ? 5 : 1;
      return rows(scene().quiet ? [] : THREADS.map((x) => ({ session_id: x.id, machine: x.mac, harness: "t3", project: x.project, cwd: "", requests: Math.round(x.tokens / 1e5) * grow, tokens: x.tokens * grow, output_tokens: 0, fable_tokens: x.fam[0] * grow,
        credentials: x.on.map((id) => labelHash(id)), first_at: sql(now - (day ? 20 : 2.5) * H), last_at: sql(now - MIN), ...families(x.fam.map((n) => n * grow)) })));
    }
    if (text.includes("session_folder_days")) {
      const last = text.includes("INTERVAL 30 DAY") ? 4 : 1;
      return rows(scene().quiet ? [] : PROJECTS.map(([project, n]) => ({ project, requests: n / 1e5 * last, tokens: n * last, fable_tokens: n * 0.4 * last, newest: now - MIN, ...families([0.4, 0.35, 0.2, 0.05, 0].map((x) => x * n * last)) })));
    }
    if (/max\(ts\) AS last_at/.test(text)) return rows([{ last_at: sql(now), first_at: sql(now - 50 * DAY) }]);
    return [];
  }
  const titled = (mac: string) => new Map(THREADS.filter((x) => x.mac === mac && x.title).map((x) => [x.id as string, { threadId: "thread:fixture-" + x.id.slice(0, 4), title: x.title as string }]));
  const handler = (o.createHandler ?? createHandler)({ logins: ["fixture"], origin: o.origin ?? "https://dash.test", secret: "fixture", page: o.page ?? page, path, events: log, hub: hub as any, ch: { queryJSON }, averageWeek: false,
    vendors: async () => ({ error: "none" }) as any, t3Threads: () => titled("m1"), m4Threads: () => ({ threads: titled("m4") }), handReading: async () => null, agyQuota: async () => null, m4: async () => ({ state: "missing", usage: null, fetched_at: null }) });
  const ask = (at: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Tailscale-User-Login", "fixture");
    return handler(new Request(new URL(at, o.origin ?? "https://dash.test"), { ...init, headers }));
  };
  /** The answer once no part of it is being read any more. */
  async function settled(refresh = false, query = "") {
    for (let i = 0; i < 400; i++) {
      const r = await ask("/api/routing-page" + query, { headers: refresh && !i ? { "X-Tokenlayer-Refresh": "1" } : {} });
      if (!r.headers.has("X-Tokenlayer-Pending")) return r.json() as Promise<any>;
      await r.arrayBuffer();
      await Bun.sleep(2);
    }
    throw Error("the answer never settled");
  }
  return { state, to, ask, settled, handler, hub, queryJSON, log: () => readFileSync(log, "utf8"), close: () => rmSync(dir, { recursive: true, force: true }) };
}
