// The whole Routing page, before and after, when one session in Top threads moved from the folder atlas to quarry an hour ago.
// Each side's own query reads the same invented rows in one throwaway ClickHouse. Main's query keeps whichever row it meets
// first, so it can show either folder. The pictures hold the read order, oldest row first, on both sides: that is the order in
// which main shows the old folder. The other order is only checked: main then shows the new folder, this branch always does.
// From the repo root, first unpack main's source into the git-ignored .local folder:
//   mkdir -p .local/base .local/home && git archive ef4cc7a471cb31a04a2d4a848d738f2ebc3fd738 src ratchet | tar -x -C .local/base
// then, with an empty HOME so that no live file can be read:
//   HOME=$PWD/.local/home PLAYWRIGHT_BROWSERS_PATH=<browsers> bun docs/proof/latest-session-folder/capture.ts <installed playwright module>
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { startLocalClickHouse } from "../../../src/lib/local-clickhouse";
import { applySchema } from "../../../src/lib/schema";
import { labelHash } from "../../../src/lib/hash";
import { fakeHub, models, state } from "../../../tests/fable/fixtures";

assert.equal(homedir(), resolve(".local/home"), "run with the empty HOME");
const { chromium } = await import(resolve(process.argv[2]!, "index.mjs"));
const dir = import.meta.dir, MIN = 60_000, H = 60 * MIN, now = Math.floor(Date.now() / MIN) * MIN;
const at = (t: number) => new Date(t).toISOString().slice(0, 23).replace("T", " "), short = (t: number) => at(t).slice(0, 19);
const id = (n: number) => `${String(n).repeat(8)}-aaaa-4aaa-8aaa-${String(n).repeat(12)}`;
let serial = 0;
const event = (n: number, minutes: number, project: string) => ({ machine: "m1", harness: "claude", path: `/s/${n}.jsonl`, generation: "g",
  byte_offset: ++serial, content_hash: "h" + serial, line_bytes: 1, ts: at(now - minutes * MIN), session_id: id(n), project, cwd: "/work/" + project,
  type: "assistant", role: "assistant", raw: "{}" });
const request = (n: number, minutes: number, total_tokens: number, model: string, credential: string) => ({ ts: at(now - minutes * MIN), execution_id: "e" + ++serial,
  request_id: "r" + serial, hub: "m1", credential: labelHash(credential), provider: "claude", model, session_id: id(n), total_tokens });
const traffic = Array.from({ length: 48 }, (_, i) => short(Math.floor(now / H) * H - i * H)).flatMap((hour, i) => [
  { credential: labelHash("a"), model: "claude-fable-5-2", hour, requests: 40, tokens: (3 + (i * 7) % 5) * 1e6, errors429: 0 },
  { credential: labelHash("b"), model: "claude-opus-5-6", hour, requests: 90, tokens: (6 + (i * 5) % 9) * 1e6, errors429: 0 }]);

// Two accounts with the split on, and a hub that reports the models and priorities the split asks for.
const hub = { ...fakeHub(), reloadBindings: async () => {} }, saved = state();
saved.mode = saved.requested.mode = "partition";
hub.rules.a = models.slice(1);
for (const [i, a] of [{ email: "one@north.example", priority: 100 }, { email: "two@south.example", priority: 50 }].entries()) {
  Object.assign(hub.obs[i]!, a);
  saved.baseline[hub.obs[i]!.id]!.email = a.email;
}
await Bun.write(".local/proof/state.json", JSON.stringify(saved));

const store = await startLocalClickHouse({ prepare: applySchema });
try {
  // Session 2 worked in atlas, then moved to quarry. The other three stayed where they were.
  await store.client.insert("session_events", [event(1, 150, "harbor"), event(1, 4, "harbor"), event(2, 160, "atlas"), event(2, 95, "atlas"),
    event(2, 60, "quarry"), event(2, 3, "quarry"), event(3, 80, "meadow"), event(4, 40, "harbor")]);
  await store.client.insert("proxy_usage", [request(1, 149, 21_400_000, "claude-opus-5-6", "b"), request(1, 4, 9_300_000, "claude-fable-5-2", "a"),
    request(2, 150, 8_200_000, "claude-opus-5-6", "b"), request(2, 3, 11_900_000, "claude-opus-5-6", "b"),
    request(3, 80, 7_600_000, "claude-sonnet-5-6", "b"), request(4, 40, 2_100_000, "claude-opus-5-6", "b")]);
  const TABLE = "FROM tokenlayer.session_events";
  const held = (sql: string, order: "ASC" | "DESC") => {
    assert.equal(sql.split(TABLE).length, 2, "one read of the session rows");
    return sql.replace(TABLE, `FROM (SELECT * ${TABLE} ORDER BY ts ${order})`) + ", max_threads=1";
  };
  const queryJSON = async (sql: string) => (sql.includes("groupUniqArray(credential)") ? await store.client.queryJSON(held(sql, "ASC"))
    : sql.includes("countIf(status_code=429)") ? traffic : sql.includes("AS first_at FROM") ? [{ last_at: short(now), first_at: short(now - 900 * H) }] : []);
  const browser = await chromium.launch(); // Headless, its own.
  const seen = new Map<number, string>();
  try {
    for (const side of ["before", "after"]) {
      const root = resolve(side === "before" ? ".local/base" : ".", "src/dashboard");
      const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts"), { sessionsSQL } = await import(root + "/advice.ts");
      const folder = async (order: "ASC" | "DESC") => (await store.client.queryJSON<any>(held(sessionsSQL(3), order))).find((r) => r.session_id === id(2)).project;
      const [oldest, newest] = [await folder("ASC"), await folder("DESC")];
      console.log(`${side}: the moved session is in "${oldest}" when the oldest row is read first, in "${newest}" when the newest is`);
      assert.deepEqual([oldest, newest], side === "before" ? ["atlas", "quarry"] : ["quarry", "quarry"]);
      const handler = createHandler({ page, path: resolve(".local/proof/state.json"), events: resolve(".local/no-events.jsonl"), hub,
        ch: { queryJSON }, t3Threads: () => new Map(), vendors: async () => ({ error: "none" }), m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
        handReading: async () => null, agyQuota: async () => null, origin: "https://dash.test", logins: ["fixture"], secret: "fixture", identityKey: null } as any);
      for (const width of [1440, 390]) {
        const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" });
        try {
          const tab = await context.newPage(), faults: string[] = [];
          tab.on("pageerror", (e: Error) => faults.push(e.message));
          // Half a minute in, so that an answer from the server's short cache still names the same minute.
          await tab.clock.setFixedTime(new Date(now + 30_000));
          await tab.route("**/*", async (route: any) => {
            const url = route.request().url();
            if (new URL(url).origin !== "https://dash.test") return route.abort();
            const res = await handler(new Request(url, { headers: { "Tailscale-User-Login": "fixture" } }));
            await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
          });
          await tab.goto("https://dash.test/routing");
          await tab.locator("#threads-rows [data-copy]").nth(3).waitFor({ state: "attached", timeout: 8000 });
          await tab.locator("#traffic-rows [data-so-far]").first().waitFor({ state: "attached", timeout: 8000 });
          await tab.evaluate(() => document.fonts.ready);
          assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
          // The folder of the moved session is the only word on the page that changes.
          const text: string = await tab.locator("main").innerText();
          assert.equal(text.split(side === "before" ? "in atlas" : "in quarry").length, 2);
          if (side === "before") seen.set(width, text); else assert.equal(text, seen.get(width)!.replace("in atlas", "in quarry"));
          await tab.screenshot({ animations: "disabled", fullPage: true, path: `${dir}/threads-${width}-${side}.png` });
          assert.equal((await tab.locator("#split-state").innerText()).trim(), "On");
          if (width === 1440) console.log((await tab.locator("#threads-rows").innerText()).replace(/\s*\n\s*/g, " | "));
          assert.deepEqual(faults, []);
        } finally { await context.close(); }
      }
    }
  } finally { await browser.close(); }
} finally { await store.stop(); }

for (const width of [1440, 390]) for (const fuzz of [0, 5]) {
  const base = `${dir}/threads-${width}`;
  const r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`]);
  console.log(`${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
  assert.equal(r.exitCode, 1, "the pictures differ");
}
