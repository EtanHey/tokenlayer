import { expect, test } from "bun:test";
import { reconcile } from "../../src/fable/recovery";
import { fakeHub, state } from "./fixtures";

const opus = "claude-opus-5-6", start = Date.UTC(2030, 0, 1);
const iso = (seconds: number) => new Date(start + seconds * 1000).toISOString();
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
      }, () => start + time * 1000, e => events.push(e));
    },
  };
}

test("one Opus 403 with the other week spent clears on the second tick", async () => {
  const f = outage();
  for (let t = 30; t < 1800; t += 30) await f.tick(t);
  expect(f.resets).toEqual([60]);
  expect(f.calls).toContain("POST /routing/cooldown/reset a");
  expect(f.events).toHaveLength(1);
});

test("ordinary usage and quota holds retain the base request and save trace", async () => {
  const f = outage();
  Object.assign(f.a, { status: "active", status_message: "", cooldowns: [] });
  for (const t of [30, 60, 90, 330]) await f.tick(t);
  expect(Bun.hash(JSON.stringify([f.calls, f.saves])).toString()).toBe("3368435382400837082");
});
