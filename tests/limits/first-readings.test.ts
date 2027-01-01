import { afterEach, expect, setSystemTime, test } from "bun:test";
import { defaults } from "../../src/fable/core";
import { labelHash } from "../../src/lib/hash";
import { limitsAnswer } from "../../src/limits/answer";
import { DAY, H, WEEK } from "../../src/limits/project";

const now = 500_000 * H, old = now - 3 * WEEK;
afterEach(() => setSystemTime());

function fixture(hours: number, weekly = now - hours * H, earliest = weekly, third = false) {
  setSystemTime(now);
  const gate = Promise.withResolvers<void>();
  const ids = ["a", "b"];
  const rows = ids.flatMap((id, i) => {
    const length = i ? hours : 90;
    return Array.from({ length }, (_, j) => ["weekly", "fable"].map(meter => ({
      credential: labelHash(id), meter, at: now - (length - j) * H, reset: now + 60 * H, u: .05 + j * .002
    }))).flat();
  });
  let questions = 0;
  const read = limitsAnswer({ async queryJSON<T>(sql: string): Promise<T[]> {
    if (sql.includes("GROUP BY id")) {
      questions++;
      await gate.promise;
      return [{ id: labelHash("a"), at: old, weekly_at: old },
        ...(hours && earliest !== Infinity ? [{ id: labelHash("b"), at: earliest, weekly_at: weekly }] : [])] as T[];
    }
    return (sql.includes("proxy_usage") ? rows : []) as T[];
  } }, { observations: async () => [...ids, ...(third ? ["c"] : [])].map(id => ({ id, auth_index: id })), state: defaults,
    ranks: () => new Map(), model: "fixture",
    quota: () => ({ utilization: null, status: "allowed", observed_at: null, reset: null }) }, false, false);
  async function next() {
    await Bun.sleep(0);
    await read.fresh(true);
    return read();
  }
  return { read, gate, next, questions: () => questions };
}

type Answer = Awaited<ReturnType<ReturnType<typeof fixture>["read"]>>;
const starts = (answer: Answer) => answer.cards[0].limits.map(l => {
  const at = l.past[0]?.pts[0][0];
  return at === undefined ? null : (at - now) / H;
});

for (const [name, hours, third, last] of [["the other one", 0, false, 77.2], ["the two others", 48, true, 162.8]] as const)
  test(`an account that was never read leaves the line of ${name} on the card, and the sum unknown`, async () => {
    const f = fixture(hours, hours ? old : undefined, undefined, third);
    const opening = await f.read();
    // Nobody knows yet whether it was ever read.
    for (const l of opening.cards[0].limits) expect([l.left, l.burn, l.future, l.past, "unread" in l]).toEqual([null, null, [], [], false]);
    f.gate.resolve();
    const answer = await f.next();
    for (const l of answer.cards[0].limits) {
      expect([l.left, l.burn, l.future, l.average, l.unread]).toEqual([null, null, [], null, 1]);
      const { pts } = l.past.at(-1)!;
      expect(pts.at(-1)![0]).toBe(now - H);
      expect(pts.at(-1)![1]).toBeCloseTo(last, 5);
    }
  });

test("a slow lookup preserves opening, then restores 90 hours after a recent join", async () => {
  const f = fixture(48);
  const opening = await f.read();
  expect(starts(opening)).toEqual([-48, -48]);
  f.gate.resolve();
  const answer = await f.next();
  expect(starts(answer)).toEqual([-90, -90]);
  for (const l of answer.cards[0].limits) {
    expect(l.future).toEqual(opening.cards[0].limits.find(m => m.id === l.id)!.future);
  }
  expect(f.questions()).toBe(1);
});

test("a first reading after the daily lookup joins the line without cutting off its tail", async () => {
  const f = fixture(2, Infinity);
  f.gate.resolve();
  await f.read();
  const answer = await f.next();
  expect(starts(answer)).toEqual([-90, -90]);
  for (const l of answer.cards[0].limits)
    expect(l.past.at(-1)?.pts.at(-1)?.[1]).toBeGreaterThan(100);
});

test("All models uses the first weekly reading and Fable uses the first of either meter", async () => {
  const f = fixture(48, now - 48 * H, old);
  f.gate.resolve();
  await f.read();
  expect(starts(await f.next())).toEqual([-90, -48]);
});

test("a failed lookup keeps the old answer and waits until the next UTC day", async () => {
  const f = fixture(48);
  const opening = await f.read();
  void f.gate.promise.catch(() => {});
  f.gate.reject(Error("unavailable"));
  expect(await f.next()).toEqual(opening);
  expect(await f.next()).toEqual(opening);
  expect(f.questions()).toBe(1);
  setSystemTime(now + DAY);
  await f.next();
  expect(f.questions()).toBe(2);
});

test("two long-standing accounts keep the base answer byte for byte despite a gap in the loaded week", async () => {
  const f = fixture(48, old);
  const opening = JSON.stringify(await f.read());
  f.gate.resolve();
  expect(JSON.stringify(await f.next()) === opening).toBe(true);
  expect(Bun.SHA256.hash(opening, "hex")).toBe("1fd45c753b678af0e40f91cecf36116d8b25cd74b1835eb8cd46b12a5eadaa4b");
});
