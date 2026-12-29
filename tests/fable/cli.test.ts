import { spawnFableCli } from "../support/fable-cli";
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { state, fakeHub, models } from "./fixtures";
import type { State, Fields } from "../../src/fable/core";

function cliFixture() {
  const hub = fakeHub(),
    s = state(),
    dir = mkdtempSync(tmpdir() + "/fable-cli-");
  const replies: { catalog?: (id: string) => Response } = {};
  s.mode = "off";
  const path = dir + "/state";
  // Start with a pre-switch state file.
  writeFileSync(path, JSON.stringify(s, (key, value) => key === "fableSplit" ? undefined : value));
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/") return new Response(""); // Event shipping fixture.
      if (url.pathname.endsWith("/credentials/models")) {
        const id = url.searchParams.get("name")!;
        if (replies.catalog) return replies.catalog(id);
        return Response.json({
          models: (await hub.catalog(id)).map((id) => ({ id })),
        });
      }
      if (url.pathname.includes("model-definitions"))
        return Response.json({
          models: (await hub.registry()).map((id) => ({ id })),
        });
      if (req.method === "PATCH") {
        const body = (await req.json()) as Fields & { name: string };
        await hub.patch(body.name, body);
        return Response.json({ status: "ok" });
      }
      return Response.json({
        files: hub.obs.map((c) => ({
          ...c,
          provider: "claude",
          account_type: "oauth",
        })),
      });
    },
  });
  const invoke = async (...args: string[]) => {
    const p = spawnFableCli(args, dir, server.url.origin, path);
    const [code, out, err] = await Promise.all([
      p.exited,
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ]);
    return { code, out, err };
  };
  const run = async (...args: string[]) => {
    const { code, out, err } = await invoke(...args);
    expect(err).toBe(""); expect(code).toBe(0);
    return out ? JSON.parse(out) : undefined;
  };
  const stored = (): State => JSON.parse(readFileSync(path, "utf8"));
  const close = () => {
    server.stop(true);
    rmSync(dir, { recursive: true });
  };
  return { hub, replies, path, invoke, run, stored, close };
}

test("baseline adoption forgets confirmed routing when the catalog GET fails after a clear", async () => {
  const { hub, replies, invoke, run, stored, close } = cliFixture();
  try {
    await run("partition");
    const before = stored();
    expect(before.applied).toBe("ON");
    const n = hub.calls.length;
    hub.obs[1].auth_index = "replacement";
    const reads: { id: string; patches: number; applied: State["applied"] }[] = [];
    replies.catalog = id => {
      reads.push({ id, patches: hub.calls.length - n, applied: stored().applied });
      return new Response(null, { status: 503 });
    };
    const result = await invoke("baseline", "adopt", "--credential", "b");
    expect(result.code).toBe(1);
    expect(result.err).toContain("hub HTTP 503");
    const clear = { name: "b", excluded_models: null, priority: null };
    expect(hub.calls.slice(n)).toEqual([{ id: "b", fields: clear }]);
    const failed = stored();
    expect(failed.applied).toBe("UNKNOWN");
    expect(reads).toEqual([{ id: "b", patches: 1, applied: "UNKNOWN" }]);
    expect(failed.reason).toContain("unconfirmed");
    expect(failed.baseline).toEqual(before.baseline);
    expect(failed.requested).toEqual(before.requested);

    delete replies.catalog;
    await run("baseline", "adopt", "--credential", "b");
    expect(stored().baseline.b.auth_index).toBe("replacement");
    expect(stored().baseline.b.models).toEqual(models);
  } finally {
    close();
  }
});

test("baseline adoption refuses a credential that changes during readback", async () => {
  const { hub, replies, invoke, stored, close } = cliFixture();
  try {
    const before = stored();
    replies.catalog = () => {
      hub.obs[1].auth_index = "changed-during-read";
      return Response.json({ models: models.map(id => ({ id })) });
    };
    const result = await invoke("baseline", "adopt", "--credential", "b");
    expect(result.code).toBe(1);
    expect(result.err).toContain("baseline adoption unconfirmed");
    expect(stored().baseline).toEqual(before.baseline);
  } finally {
    close();
  }
});

test("partition persists Fable on A across plain partition and restores reset-first", async () => {
  const { hub, invoke, run, stored, close } = cliFixture();
  try {
    const now = Math.floor(Date.now() / 1000);
    for (const [i, c] of hub.obs.entries())
      c.quota!.signals!["Anthropic-Ratelimit-Unified-7d-Reset"] = String(now + (i ? 3600 : 7200));
    expect((await run("partition", "--fable-on-a")).requested.fableSplit).toBe("fable-on-a");
    expect(hub.obs.map(c => c.priority)).toEqual([100, 50]);
    expect(hub.rules).toEqual({ a: models.slice(1), b: [] });
    await run("partition");
    expect(stored().requested.fableSplit).toBe("fable-on-a");
    expect((await run("status", "--json")).requested.fableSplit).toBe("fable-on-a");
    expect(hub.obs.map(c => c.priority)).toEqual([100, 50]);
    expect(hub.rules).toEqual({ a: models.slice(1), b: [] });
    expect((await invoke("partition", "--fable-on-a", "--reset-first")).code).toBe(1);
    await run("partition", "--reset-first");
    expect((await run("status", "--json")).requested.fableSplit).toBe("reset-first");
    expect(hub.obs.map(c => c.priority)).toEqual([50, 100]);
    expect(hub.rules).toEqual({ a: [], b: [] });
  } finally {
    close();
  }
});

test("real CLI refuses set; partition/off/adopt/status use API-only readbacks", async () => {
  const { hub, path, invoke, run, stored, close } = cliFixture();
  try {
    const refused=await invoke("set", "--account", "a");
    expect(refused.code).toBe(1);expect(refused.err).toContain('fable partition');expect(hub.calls).toHaveLength(0);
    expect((await run("partition", "--account", "b")).applied).toBe("ON");
    expect(stored().requested.fableAccount).toBe("a");
    expect(stored().requested.mode).toBe("partition");
    expect(stored().requested.fableSplit).toBe("reset-first");
    await run("partition", "--strict", "--no-spillover", "--allow-non-fable-on-fable-account");
    expect(stored().requested.strictFableAccount).toBe(false);
    expect(stored().requested.spillover).toBe("auto");
    expect(stored().requested.allowNonFableOnFableAccount).toBe(false);
    expect((await run("off")).applied).toBe("OFF");
    expect(stored().mode).toBe("off"); expect(stored().applied).toBe("OFF");
    await run("resets", "set", "--account", "a", "--left", "2", "--confirmed");
    expect(stored().resets).toEqual({ a: { left: 2, kind: "unknown", confirmedByEtan: true, confirmedZero: false, source: "etan" } });
    for (const args of [
      ["--account", "missing", "--left", "2", "--confirmed"],
      ["--account", "a", "--left", "-1", "--confirmed"],
      ["--account", "a", "--left", "1.5", "--confirmed"],
      ["--account", "a", "--left", "2"],
      ["--account", "a", "--left", "", "--confirmed"],
      ["--account", "a", "--left", "2", "--confirmed", "--kind", "other"],
      ["--account", "a", "--left", "2", "--confirmed", "--expires", "garbage"],
    ]) {
      const before = readFileSync(path, "utf8");
      expect((await invoke("resets", "set", ...args)).code).toBe(1);
      expect(readFileSync(path, "utf8")).toBe(before);
    }
    await run("partition", "--account", "a", "--no-non-fable-spill");
    expect(stored().mode).toBe("partition");expect(stored().nonFableSpill).toBe(true);
    await run("partition", "--non-fable-spill");
    expect(stored().requested.nonFableSpill).toBe(true);
    expect((await run("status", "--json")).requested.mode).toBe("partition");
    await run("off");
    const n = hub.calls.length;
    const status = await run("status", "--json");
    expect(status.requested.mode).toBe("off");
    expect(status.applied).toBe("OFF");
    expect(Array.isArray(status.policy.desired)).toBe(true);
    expect(
      status.policy.desired.map((x: { account: number }) => x.account),
    ).toEqual([0, 1]);
    expect(status.baseline).toBeUndefined();
    expect(JSON.stringify(status)).not.toContain("auth_index");
    expect(hub.calls.length).toBe(n);
    // A replacement must be explicitly re-adopted and loses the old identity binding.
    hub.obs[1].auth_index = "new-index";
    expect((await run("status", "--json")).applied).toBe("UNKNOWN");
    await run("baseline", "adopt", "--credential", "b");
    expect(stored().baseline.b.auth_index).toBe("new-index");
    expect((await run("off")).applied).toBe("OFF");
  } finally {
    close();
  }
});
