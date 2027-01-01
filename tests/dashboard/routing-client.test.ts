// Claims the current Routing answer makes about controller events and traffic.
import { expect, test } from "bun:test";
import { changes, offStretches, since } from "../../src/routing/log";
import { namesOf, routes, routingAnswer, type HubAccount } from "../../src/routing/answer";
import { TOKEN_SPANS, spanBuckets } from "../../src/dashboard/overview";
import { offGapEvents, offGapNow } from "./fixtures/routing-off-gap";

const H = 3600_000, now = Date.now();
const iso = (h: number) => new Date(now - h * H).toISOString();

test("confirmation dates the last matching readback, not the request", () => {
  const events = ["a", "b"].flatMap((id, i) => [
    { id, op: "one", stage: "restrict", status: "intent", at: iso(4) },
    { id, op: "one", stage: "restrict", status: "readback", at: iso(i + 1) },
  ]);
  expect(since(changes(events, id => id, now), true)?.at).toBe(now - H);
});

test("detected resets distinguish zero from an unknown count", () => {
  const events = ["fable", "weekly"].map((kind, i) =>
    ({ account: "a", stage: "reset-used", source: "detected", kind, left: i ? null : 0, at: iso(i + 1) }));
  expect(changes(events, id => id, now).map(e => [e.kind, e.sum, e.steps[0]!.d])).toEqual([
    ["Reset", "a: a Fable reset was used", "The account's readings show it. 0 left"],
    ["Reset", "a: a weekly reset was used", "The account's readings show it. The number left is unknown"],
  ]);
});

test("only confirmed switches bound an off interval, never a later observation", () => {
  const off = { stage: "off", status: "readback", at: iso(3) };
  const on = { stage: "restrict", status: "readback", at: iso(1) };
  expect(offStretches([on, off], false, now)).toEqual([[now - 3 * H, now - H]]);
  expect(offStretches([off, { ...on, observed: true }], false, now)).toEqual([]);
  expect(offStretches([{ ...off, status: "intent" }], true, now)).toEqual([]);
});

test("consecutive off readbacks start shading at the latest confirmation", () => {
  expect(offStretches(offGapEvents, true, offGapNow)).toEqual([[Date.parse(offGapEvents[2]!.at), offGapNow]]);
});

const account: HubAccount = { key: "a", name: "a", ids: [], handle: null, gone: null, rank: 0, week: null, out: false,
  fable: true, pauses: [], five: null, models: ["claude-fable-5-2", "vendor-fable-preview"],
  saved: { left: null, kind: null, until: null, used: null, checked: null } };

test("a Fable refusal leaves an unrelated lookalike model alone", () => {
  expect(Object.fromEntries(routes([account], now))).toEqual({ "claude-fable-5-2": null, "vendor-fable-preview": "a" });
});

test("family names require Claude ids and allow older versions before the family", () => {
  const models = ["claude-fable-5-2", "CLAUDE-OPUS-4-8", "claude-sonnet-5-5", "claude-3-5-haiku-20241022", "my-opus-finetune"];
  expect(namesOf(models, models)).toEqual(["Fable", "Opus", "Sonnet", "Haiku", "my-opus-finetune"]);
});

test("traffic adds rows within each bar and keeps families and accounts separate", async () => {
  const starts = spanBuckets(TOKEN_SPANS["7d"], now);
  const row = (i: number, tokens: number, model = "claude-opus-5", credential = "a", offset = 0) =>
    ({ credential, model, tokens, hour: starts[i]! + offset, errors429: 0 });
  const rows = [row(3, 7), row(3, 4, undefined, "a", 3 * H), row(4, 2), row(3, 6, "claude-sonnet-5"),
    row(3, 10, "claude-opus-5", "b"), row(0, 100, undefined, "a", -H)];
  const answer = routingAnswer({ queryJSON: async <T>(sql: string) => sql.startsWith("bars ") ? rows as T[] : [] }, {
    tokensSQL: span => "bars " + span, nameThreads: () => [],
    limits: { plan: () => undefined, fresh: async () => undefined } as any,
    hub: async () => ({ applied: "ON", reason: "", mode: "partition", rule: "reset", when: "reset", changing: false,
      fable: null, accounts: [account, { ...account, key: "b" }], events: [], lost: 0 }),
  });
  await answer();
  while (answer.working(false)) await Bun.sleep(1);
  const by = (await answer()).bars["7d"]!.by;
  const bars = (n: number, next = 0) => starts.map((_, i) => i === 3 ? n : i === 4 ? next : 0);
  expect(by.a!.fam).toEqual({ opus: bars(11, 2), sonnet: bars(6) });
  expect(by.b!.fam).toEqual({ opus: bars(10) });
});
