import { expect, spyOn, test } from "bun:test";
import { dashboardServer, start } from "../../src/dashboard/server";
import * as vendors from "../../src/dashboard/vendor-history";
import * as sources from "../../src/dashboard/vendor-sources";
import * as routing from "../../src/fable/routing";
import * as storage from "../../src/fable/storage";
import * as env from "../../src/lib/env";
import * as handles from "../../src/lib/account-handle";
import * as agents from "../../src/agents/answer";
import * as limits from "../../src/limits/answer";
import { ReadQueue } from "../../src/lib/read-queue";
import { israelDay } from "../../src/usage-daily/types";
import { ClickHouse } from "../../src/lib/clickhouse";

test("start passes the handler queue to routing history and vendor collection", async () => {
  // Run start itself, with no installed files, warm-up reads or collection timer.
  const agentAnswer = agents.agentsAnswer, limitsAnswer = limits.limitsAnswer;
  const spies = [
    spyOn(env, "loadEnvFiles").mockReturnValue({ TOKENLAYER_DASHBOARD_LOGINS: "a",
      TOKENLAYER_DASHBOARD_ORIGIN: "https://dash.test", TOKENLAYER_DASHBOARD_PORT: "0" }),
    spyOn(handles, "accountKey").mockReturnValue(null),
    spyOn(storage, "statePath").mockReturnValue("/nonexistent-queue/state.json"),
    spyOn(sources, "localVendorSource").mockReturnValue({} as ReturnType<typeof sources.localVendorSource>),
    spyOn(limits, "limitsAnswer").mockImplementation((ch, source) => limitsAnswer(ch, source)),
  ];
  const handler = spyOn(agents, "agentsAnswer").mockImplementation(ch => agentAnswer(ch));
  const hub = spyOn(routing, "routingHub");
  const collector = spyOn(vendors, "startVendorCollection").mockReturnValue(
    Object.assign(() => {}, { fresh: async () => { throw Error("unexpected collection"); } }));
  let server: ReturnType<typeof start> | undefined;
  try {
    server = start();
    const queue = handler.mock.calls[0]![0];
    expect(queue).toBeInstanceOf(ReadQueue);
    expect(queue).toBe(hub.mock.calls[0]![1]);
    expect(queue).toBe(collector.mock.calls[0]![0]);
  } finally {
    for (const spy of [...spies, handler, hub, collector]) spy.mockRestore();
    await server?.stop(true);
  }
});

function fixture() {
  const client = ClickHouse.fromEnv({});
  const sent: string[] = [], gates = Array.from({ length: 13 }, () => Promise.withResolvers<string>());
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
  // Four collector reads leave just two places for three independent page spans.
  const busy = Array.from({ length: 4 }, () => ch.queryJSON("collector"));
  const requests = ["week", "30d", "90d"].map((span, i) =>
    fetch(new Request("https://dash.test/api/spend-page?span=" + span,
      { headers: { "Tailscale-User-Login": i === 0 ? "a" : "b" } })));
  await Promise.resolve();
  expect(sent).toHaveLength(6);
  const now = Date.now(), today = israelDay(now);
  // Each span reads the store clock, then its rows and the Macs' heartbeats.
  gates.forEach((g, i) => g.resolve(i >= 4 && i < 7 ? JSON.stringify({ now, today, first_day: today, updated: now }) : ""));
  await Promise.all(busy);
  expect((await Promise.all(requests)).map(r => r.status)).toEqual([200, 200, 200]);
  expect(sent).toHaveLength(13);
});
