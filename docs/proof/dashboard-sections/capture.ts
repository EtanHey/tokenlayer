// Agents and Spend by project, before and after, whole pages, for the same invented store. The pages still ask for the full
// answers, so nothing may change to the pixel. The part-only answers no page asks for yet are compared with the full ones.
// From the repo root, first unpack main's source into the git-ignored .local folder:
//   mkdir -p .local/base .local/home && git archive ef4cc7a471cb31a04a2d4a848d738f2ebc3fd738 src ratchet | tar -x -C .local/base
// then, with an empty HOME so that no live file can be read:
//   HOME=$PWD/.local/home PLAYWRIGHT_BROWSERS_PATH=<browsers> bun docs/proof/dashboard-sections/capture.ts <installed playwright module>
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fakeHub } from "../../../tests/fable/fixtures";

assert.equal(homedir(), resolve(".local/home"), "run with the empty HOME");
const { chromium } = await import(resolve(process.argv[2]!, "index.mjs"));
const dir = import.meta.dir, MIN = 60_000, H = 60 * MIN, M = 1e6, now = Math.floor(Date.now() / MIN) * MIN;
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(now);
const ch = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " ");

// Agents: a week of hours on both Macs, busy by day and quiet at night. Machine "" is both Macs together.
const hour = Math.floor(now / H) * H, hours = Array.from({ length: 168 }, (_, i) => hour - i * H).flatMap((t, i) => {
  const wave = Math.max(0, Math.sin((new Date(t).getUTCHours() - 4) / 24 * 2 * Math.PI)), m4 = Math.round(9 * wave) + i % 3, m1 = Math.round(4 * wave) + i % 2;
  return [["m1", m1], ["m4", m4], ["", m1 + m4]].map(([machine, agents]) => ({ machine, hour: t / 1000, agents }));
});
const counts = [["m1", 2, 4, 19], ["m4", 5, 8, 41], ["", 7, 12, 60]].map(([machine, running_now, last_hour, last_day]) =>
  ({ machine, running_now, last_hour, last_day, last_event: ch(now - MIN) }));
const beats = ["m1", "m4"].map((machine) => ({ machine, last_beat: now - 2 * MIN, result: "ok", error_class: "" }));

// Spend: three weeks of daily rows in five invented projects; the store answers the days it is asked for.
const { addDays, spendMetaSQL } = await import("../../../src/dashboard/spend");
const { agentsNowSQL, agentsSpanSQL, clockSQL, heartbeatSQL } = await import("../../../src/dashboard/overview");
const USE = [["atlas", "claude-code", "claude", "claude-opus-5-6", 42], ["harbor", "t3-stamped", "t3", "claude-fable-5-2", 31],
  ["meadow", "codex-cli", "codex", "gpt-6.1-terra", 24], ["quarry", "agent-sdk", "claude", "claude-sonnet-5-6", 11], ["", "codex-scripted", "codex", "gpt-6-luna", 5]] as const;
const daily = Array.from({ length: 21 }, (_, i) => addDays(today, -i)).flatMap((period, i) => USE.map(([project, client, harness, model, size], j) => {
  const tokens = size * (1 + ((i * 3 + j) % 5) / 4) * M;
  return { period, project, client, harness, model, input: tokens * 0.02, output: tokens * 0.03, cache_read: tokens * 0.95, cache_write: 0, reasoning: 0, messages: 40 };
}));
const asked = new Set<string>();
const queryJSON = async (sql: string): Promise<any[]> => {
  const answer = (name: string, rows: any[]) => { asked.add(name); return rows; };
  if (sql === clockSQL) return answer("clock", [{ now }]);
  if (sql === agentsNowSQL) return answer("counts", counts);
  if (sql === heartbeatSQL) return answer("beats", beats);
  if (sql === agentsSpanSQL("7d")) return answer("hours", hours);
  if (sql === spendMetaSQL) return answer("meta", [{ today, now, first_day: addDays(today, -20), updated: now - 5 * MIN, agent_first: "" }]);
  const days = /day >= toDate\('([\d-]+)'\) AND day <= toDate\('([\d-]+)'\)/.exec(sql);
  return days ? answer("daily", daily.filter((r) => r.period >= days[1]! && r.period <= days[2]!)) : [];
};

const PAGES = [
  { name: "agents", url: "/agents", api: "/api/overview", section: "?agents=7d&section=agents", ready: "#macs article svg .base", says: ["working now", "in the last hour"] },
  { name: "spend", url: "/spend", api: "/api/spend", section: "?span=week&section=spend", ready: "#spend-rows .row.apps", says: ["atlas", "harbor", "meadow", "quarry"] },
];
const seen = new Map<string, string>(), same = (key: string, text: string) => { if (seen.has(key)) assert.equal(text, seen.get(key), key); else seen.set(key, text); };
// The overview also carries accounts and forecasts, which the Agents page does not draw and whose ages follow the real clock.
const drawn = (name: string, body: string) => { const { as_of, agents } = JSON.parse(body); return name === "agents" ? JSON.stringify({ as_of, agents }) : body; };
const browser = await chromium.launch(); // Headless, its own.
try {
  for (const side of ["before", "after"]) {
    const root = resolve(side === "before" ? ".local/base" : ".", "src/dashboard");
    const { createHandler } = await import(root + "/server.ts"), { page } = await import(root + "/page.ts");
    const handler = createHandler({ page, path: resolve(".local/no-state.json"), events: resolve(".local/no-events.jsonl"), hub: { ...fakeHub(), reloadBindings: async () => {} },
      ch: { queryJSON }, t3Threads: () => new Map(), vendors: async () => ({ error: "none" }), m4: async () => ({ state: "missing", usage: null, fetched_at: null }),
      handReading: async () => null, agyQuota: async () => null, origin: "https://dash.test", logins: ["fixture"], secret: "fixture", identityKey: null } as any);
    const ask = (url: URL) => handler(new Request(url, { headers: { "Tailscale-User-Login": "fixture" } })) as Promise<Response>;
    for (const { name, url, api, section, ready, says } of PAGES) {
      let full = "";
      for (const width of [1440, 390]) {
        const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "dark" });
        try {
          const tab = await context.newPage(), faults: string[] = [], requests: string[] = [];
          tab.on("pageerror", (e: Error) => faults.push(e.message));
          await tab.clock.setFixedTime(new Date(now));
          await tab.route("**/*", async (route: any) => {
            const to = new URL(route.request().url());
            if (to.origin !== "https://dash.test") return route.abort();
            const res = await ask(to), body = Buffer.from(await res.arrayBuffer());
            if (to.pathname === api) { requests.push(to.search); same(`${name} answer`, drawn(name, body.toString())); full = body.toString(); }
            await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body });
          });
          await tab.goto("https://dash.test" + url);
          await tab.locator(ready).first().waitFor({ state: "attached", timeout: 8000 });
          await tab.evaluate(() => document.fonts.ready);
          assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
          const text: string = await tab.locator("main").innerText();
          for (const word of says) assert(text.includes(word), word);
          same(`${name} ${width}`, text);
          await tab.screenshot({ animations: "disabled", fullPage: true, path: `${dir}/${name}-${width}-${side}.png` });
          assert(requests.length > 0 && requests.every((q) => !q.includes("section")), "the page asks for the full answer");
          assert.deepEqual(faults, []);
          console.log(`${side} ${name} ${width}: asked ${api}${requests[0]}`);
        } finally { await context.close(); }
      }
      // The part-only answer: the same numbers as the full one, in fewer bytes. Main does not know the parameter.
      const part = await (await ask(new URL(api + section, "https://dash.test"))).text();
      console.log(`${side} ${api}${section}: ${Buffer.byteLength(part)} bytes, the full answer ${Buffer.byteLength(full)}`);
      if (side === "after") {
        const [a, b] = [JSON.parse(part), JSON.parse(full)];
        assert(part.length < full.length);
        if (name === "agents") assert.deepEqual(a, { as_of: b.as_of, agents: b.agents });
        else assert.deepEqual([a.total.tokens, a.total.cost, a.agents, a.models], [b.total.tokens, b.total.cost, b.agents, b.models]);
      }
    }
  }
  assert.deepEqual([...asked].sort(), ["beats", "clock", "counts", "daily", "hours", "meta"]);
} finally { await browser.close(); }

for (const { name } of PAGES) for (const width of [1440, 390]) for (const fuzz of [0, 5]) {
  const base = `${dir}/${name}-${width}`;
  const r = Bun.spawnSync(["magick", "compare", "-metric", "AE", "-fuzz", fuzz + "%", base + "-before.png", base + "-after.png", `${base}-diff-${fuzz}.png`]);
  console.log(`${name} ${width} px, ${fuzz}%: ${r.stderr.toString().trim()} pixels differ`);
  assert.equal(r.exitCode, 0, "the pictures are the same");
}
