import { expect, test } from "bun:test";
import { dashboardServer } from "../../src/dashboard/server";
import { ClickHouse } from "../../src/lib/clickhouse";

function fixture() {
  const client = ClickHouse.fromEnv({});
  const sent: string[] = [], gates = Array.from({ length: 10 }, () => Promise.withResolvers<string>());
  const calls: Parameters<ClickHouse["exec"]>[] = [];
  client.exec = (...args) => {
    calls.push(args);
    sent.push(args[0].split("\n")[0]);
    if (args[0] === "throw") throw Error("sync");
    return gates[sent.length - 1].promise;
  };
  const server = dashboardServer(client, {}, { logins: ["a", "b"], origin: "https://dash.test",
    secret: "fixture", path: "/nonexistent-queue/state.json", t3Threads: () => null });
  return { ...server, sent, gates, calls, client };
}

test("nine mixed reads share six places in arrival order and keep the original options", async () => {
  const { ch, sent, gates, calls, client } = fixture();
  const options = { timeout: false as const, queryId: "last", headers: () => {} };
  const reads = Array.from({ length: 9 }, (_, i) => i % 2 ? ch.queryJSON(String(i)) : ch.exec(String(i), options));
  expect(sent).toEqual(["0", "1", "2", "3", "4", "5"]);
  expect(ch.config).toBe(client.config);
  let inserted = false;
  client.insert = async () => { inserted = true; };
  await ch.insert("fixture", []);
  expect(inserted).toBe(true);
  for (const [n, i] of [3, 1, 4].entries()) {
    gates[i].resolve("");
    await reads[i];
    expect(sent.slice(6)).toEqual(["6", "7", "8"].slice(0, n + 1));
  }
  expect(calls[8][1]).toBe(options);
  gates.forEach(g => g.resolve(""));
  await Promise.all(reads);
});

test("cancelled waiters leave immediately and never reach the client", async () => {
  const { ch, sent, gates } = fixture(), cancel = new AbortController();
  const busy = Array.from({ length: 6 }, () => ch.exec("busy"));
  const waiting = ch.queryJSON("cancel", { signal: cancel.signal });
  const next = ch.exec("next");
  cancel.abort(Error("gone"));
  expect(sent).toHaveLength(6);
  await expect(waiting).rejects.toBe(cancel.signal.reason);
  await expect(ch.exec("late", cancel.signal)).rejects.toBe(cancel.signal.reason);
  gates.forEach(g => g.resolve(""));
  await Promise.all([...busy, next]);
  expect(sent.slice(6)).toEqual(["next"]);
});

test("running abort waits for settlement, rejection and synchronous throw both free places", async () => {
  const { ch, sent, gates, calls } = fixture(), cancel = new AbortController();
  const running = ch.exec("running", cancel.signal), failed = ch.queryJSON("failed");
  const busy = Array.from({ length: 4 }, () => ch.exec("busy"));
  const thrown = (async () => ch.exec("throw"))().catch(e => e.message);
  const next = ch.exec("next"), last = ch.exec("last");
  cancel.abort();
  expect(calls[0][1]).toBe(cancel.signal);
  expect(sent).toHaveLength(6);
  gates[1].reject(Error("failed"));
  await expect(failed).rejects.toThrow("failed");
  expect(await thrown).toBe("sync");
  expect(sent.slice(6)).toEqual(["throw", "next"]);
  gates[0].reject(cancel.signal.reason);
  await expect(running).rejects.toBe(cancel.signal.reason);
  expect(sent.slice(6)).toEqual(["throw", "next", "last"]);
  gates.forEach(g => g.resolve(""));
  await Promise.all([...busy, next, last]);
});

test("start shares one queue across simultaneous handler requests and the collector client", async () => {
  const { fetch, ch, sent, gates } = fixture();
  const collector = ch.queryJSON("collector");
  const requests = ["a", "b"].flatMap(login => ["week", "lastweek"].map(span =>
    fetch(new Request("https://dash.test/api/overview?section=spend&spend=" + span,
      { headers: { "Tailscale-User-Login": login } }))));
  await Promise.resolve(); // readCache dispatches each miss in a microtask
  expect(sent).toHaveLength(6);
  gates.forEach((g, i) => g.resolve(i % 2 ? JSON.stringify({ now: Date.now() }) : ""));
  await collector;
  expect((await Promise.all(requests)).map(r => r.status)).toEqual([200, 200, 200, 200]);
  expect(sent).toHaveLength(9);
});
