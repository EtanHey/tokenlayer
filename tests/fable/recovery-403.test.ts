import { expect, test } from "bun:test";
import { reconcile } from "../../src/fable/recovery";
import { fakeHub, state } from "./fixtures";

const opus = "claude-opus-5-6", NOW = Math.floor(Date.now() / 1000) * 1000;
const iso = (seconds: number) => new Date(NOW + seconds * 1000).toISOString();
const message = JSON.stringify({ error: { type: "permission_error", message: "oauth_not_allowed_for_organization" } });

function outage() {
  const hub = fakeHub(), [a, b] = hub.obs;
  let s = state(), saved = "", time = 0, crash = false;
  const resets: number[] = [], calls: string[] = [], events: unknown[] = [], saves: string[] = [];
  for (const c of hub.obs) {
    Object.assign(c, { provider: "claude", account_type: "oauth" });
    delete c.quota;
    delete c.model_quotas;
    delete c.catalog;
    s.baseline[c.id].models.push(opus);
  }
  function hold(at: number) {
    a.status = "error";
    a.status_message = message;
    a.cooldowns = [{ scope: "model", model_key: opus, reason: "payment_required", http_status: 403, retry_at: iso(at + 1800) }];
  }
  hold(0);
  b.cooldowns = [{ scope: "model", model_key: opus, reason: "quota", http_status: 429, retry_at: iso(86400) }];
  const api = {
    observations: async () => { calls.push("list"); return hub.observations(); },
    async request(method: string, path: string, body?: unknown) {
      const id = (body as { auth_index: string }).auth_index;
      calls.push(method + " " + path + " " + id);
      if (path === "/routing/cooldown/reset") {
        resets.push(time);
        a.cooldowns = [];
        a.status = "active";
        delete a.status_message;
        return {};
      }
      return { status_code: 200, body: JSON.stringify({ seven_day: {
        utilization: id === "b" && b.cooldowns?.length ? 100 : 61, resets_at: iso(86400),
      } }) };
    },
  };
  return { a, b, hub, api, hold, resets, calls, saves, events, get s() { return s; },
    restart() { s = JSON.parse(saved); crash = false; },
    crashOnSave() { crash = true; },
    tick(at: number) {
      time = at;
      return reconcile(s, api, () => {
        saved = JSON.stringify(s);
        saves.push(saved);
        if (crash) throw Error("power loss");
      }, () => NOW + time * 1000, e => events.push(e));
    },
  };
}

test("one Opus 403 with the other week spent clears on the second tick", async () => {
  const f = outage();
  for (let t = 30; t < 1800; t += 30) await f.tick(t);
  expect(f.resets).toEqual([60]);
  expect(f.calls).toContain("POST /routing/cooldown/reset a");
  expect(f.events).toEqual([{ op: expect.any(String), stage: "403-cooldown-reset", at: iso(60), attempt: 1 }]);
});

test("persistent refusals wait 45 seconds, then five and fifteen minutes, then six hours", async () => {
  const f = outage();
  for (const t of [44, 45, 344, 345, 1244, 1245, 2145, 22844, 22845]) {
    if (t === 22844) f.hold(t - 60);
    await f.tick(t);
    if (!f.a.cooldowns?.length) f.hold(t + 1);
  }
  expect(f.resets).toEqual([45, 345, 1245, 22845]);
  expect(f.events).toHaveLength(4);
  expect(f.calls).not.toContain("POST /requests/api-call a");
});

test("a crash after saving spends the try even when the hub saw no reset", async () => {
  const f = outage();
  await f.tick(30);
  f.crashOnSave();
  await expect(f.tick(60)).rejects.toThrow("power loss");
  f.restart();
  await f.tick(359);
  expect(f.resets).toEqual([]);
  await f.tick(360);
  expect(f.resets).toEqual([360]);
});

test("only a verified completion later than both the last try and refusal starts over", async () => {
  const f = outage();
  await f.tick(45);
  f.hold(60);
  for (const at of [45, 60, 200, 61]) {
    Object.assign(f.a, { last_inference_verified_at: iso(at) });
    await f.tick(110);
  }
  expect(f.resets).toEqual([45, 110]);
  expect(f.events.at(-1)).toMatchObject({ attempt: 1 });
});

test("a peer with room prevents a reset even when it appears after the held account", async () => {
  const f = outage();
  f.b.cooldowns = [];
  await f.tick(60);
  expect(f.resets).toEqual([]);
});

test("a changed last look cancels the reset", async () => {
  const f = outage();
  const read = f.api.observations;
  f.api.observations = async () => {
    const obs = await read();
    f.a.next_retry_after = iso(1800);
    return obs;
  };
  await f.tick(60);
  expect(f.resets).toEqual([]);
  expect(f.events).toEqual([]);
});

test("active and fully unavailable accounts can both carry the same hold", async () => {
  for (const fields of [{ status: "active", status_message: "" },
    { unavailable: true, next_retry_after: iso(1800), status_message: "payment_required" }]) {
    const f = outage();
    Object.assign(f.a, fields);
    await f.tick(60);
    expect(f.resets).toEqual([60]);
  }
});

test("no reset on ambiguous, mixed or unrelated errors or a changed identity", async () => {
  for (const change of [
    ...[401, 402, undefined].map(code => (f: ReturnType<typeof outage>) => { f.a.cooldowns![0].http_status = code; }),
    ...["invalid_grant", "credit balance is too low", "tos_violation", "cloudflare challenge", "quota exhausted", "{bad"]
      .map(msg => (f: ReturnType<typeof outage>) => { f.a.status_message = msg; }),
    (f: ReturnType<typeof outage>) => f.a.cooldowns!.push(...f.b.cooldowns!),
    (f: ReturnType<typeof outage>) => { f.a.disabled = true; },
    (f: ReturnType<typeof outage>) => { f.a.auth_index = "new"; },
    (f: ReturnType<typeof outage>) => f.hub.obs.push({ ...f.a, id: "duplicate" }),
  ]) {
    const f = outage();
    change(f);
    await f.tick(60);
    expect(f.resets).toEqual([]);
  }
});

test("ordinary usage and quota holds retain the base request and save trace", async () => {
  const f = outage();
  Object.assign(f.a, { status: "active", status_message: "", cooldowns: [] });
  for (const t of [30, 60, 90, 330]) await f.tick(t);
  // Preserve the base trace across runs by comparing timestamps as offsets from the fixture clock.
  const saves = f.saves.map(save => JSON.parse(save, (key, value) => {
    if (!["checkedAt", "answeredAt", "observedAt", "reset"].includes(key)) return value;
    return typeof value === "string" ? `iso:${Date.parse(value) - NOW}` : value - NOW;
  }));
  expect(Bun.hash(JSON.stringify([f.calls, saves])).toString()).toBe("13274841431557415195");
});
