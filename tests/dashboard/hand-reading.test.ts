import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv } from "../support/child-process";
import { readHandReading } from "../../src/dashboard/hand-reading";
import { createHandler } from "../../src/dashboard/server";
import { fakeHub } from "../fable/fixtures";

test("the hand-reading command replaces a private file and rejects invalid writes", async () => {
  const home = await mkdtemp(join(tmpdir(), "tokenlayer-hand-"));
  const dir = join(home, ".config/tokenlayer"), file = join(dir, "hand-readings.json");
  const at = new Date(Date.now() - 60_000);
  const reset = new Date(at.getTime() + 3 * 86_400_000);
  const offsetAt = new Date(at.getTime() + 2 * 3_600_000).toISOString().replace("Z", "+02:00");
  const args = ["--at", offsetAt, "--gemini-weekly", "100", "--gemini-5h", "30.5",
    "--other-weekly", "50", "--other-5h", "100", "--other-weekly-resets", reset.toISOString()];
  const cli = (...args: string[]) => Bun.spawnSync(["sh", "bin/tokenlayer", "hand-reading", "antigravity", ...args],
    { env: childEnv({ HOME: home }) });
  try {
    expect(await readHandReading(file)).toBeNull();
    const first = cli(...args);
    expect(first.exitCode).toBe(0);
    const body = JSON.parse(await readFile(file, "utf8"));
    expect(JSON.parse(first.stdout.toString())).toEqual(body);
    expect(JSON.parse(cli("--show").stdout.toString())).toEqual(body);
    expect(await readHandReading(file)).toEqual(body.antigravity);
    expect(body.antigravity.read_at).toBe(at.toISOString());
    expect(body.antigravity.pools.gemini).toEqual({ weekly_left: 100, five_hour_left: 30.5 });
    expect(body.antigravity.pools.other.weekly_resets_at).toBe(reset.toISOString());
    const before = await stat(file);
    expect(before.mode & 0o777).toBe(0o600);
    for (const invalid of ["101", "0x32", "1e1"]) {
      expect(cli(...args.map(s => s === "30.5" ? invalid : s)).exitCode).toBe(1);
    }
    expect((await stat(file)).ino).toBe(before.ino);
    expect(cli(...args.map(s => s === "30.5" ? "0" : s)).exitCode).toBe(0);
    expect((await stat(file)).ino).not.toBe(before.ino);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await readHandReading(file))?.pools.gemini.five_hour_left).toBe(0);
    expect(await readdir(dir)).toEqual(["hand-readings.json"]);

    const route = () => createHandler({
      logins: ["fixture"], origin: "https://dash.test", secret: "fixture", hub: fakeHub() as never,
      ch: { queryJSON: async () => [] }, vendors: async () => ({ error: "Vendor snapshot unavailable" }),
      path: join(home, "state.json"), agyQuota: async () => null, handReading: () => readHandReading(file),
    });
    const request = async () => (await (await route()(new Request("https://dash.test/api/usage", {
      headers: { "Tailscale-User-Login": "fixture", "X-Tokenlayer-Refresh": "1" },
    }))).json()).labs.find((lab: { id: string }) => lab.id === "antigravity");
    expect(await request()).toMatchObject({ source: "hand", read_at: at.toISOString(), used_pct: 100 });
    const badEntries = [
      { ...body.antigravity, read_at: "yesterday" },
      { ...body.antigravity, pools: { ...body.antigravity.pools, gemini: {} } },
      { ...body.antigravity, pools: { ...body.antigravity.pools, gemini: { weekly_left: -1, five_hour_left: 100 } } },
    ];
    for (const bad of ["{", ...badEntries.map(antigravity => JSON.stringify({ antigravity }))]) {
      await writeFile(file, bad);
      expect(await readHandReading(file)).toBeNull();
      expect(cli("--show").exitCode).toBe(1);
    }
    expect(await request()).toMatchObject({ source: null, used_pct: null, stale: true });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
