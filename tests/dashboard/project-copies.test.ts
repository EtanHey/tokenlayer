import { expect, test } from "bun:test";
import { spend } from "../../src/dashboard/overview";
import { addDays, spendAll } from "../../src/dashboard/spend";
import { threadName } from "../../src/dashboard/threads";

const now = Date.now(), today = new Date(now).toISOString().slice(0, 10), yesterday = addDays(today, -1);
const row = (project: string, input = 1) => ({ project, period: today, client: "claude-code", harness: "claude",
  model: "claude-opus-5", input, output: 0, cache_read: 0, cache_write: 0, messages: 1, reasoning: 0 });
const answer = (rows: ReturnType<typeof row>[]) => spendAll(rows, { today, first_day: yesterday, now, updated: now },
  "30d", { from: yesterday, to: today, bucket: "day" });

test("Spend uses the longest matching project name and preserves unrelated names", () => {
  const cases = [
    ["golems-bake-astra", "golems"], ["tokenlayer-refs", "tokenlayer"], ["brainlayer-p0-datapipe", "brainlayer"],
    ["voicelayer-lab", "voicelayer"], ["mcplayer-next", "mcplayer"], ["skill-creator-try", "skill-creator"],
    ["cmuxlayer-test", "cmuxlayer"], ["narrationlayer-a", "narrationlayer"], ["t3layer-a", "t3layer"],
    ["t3code-demo", "t3code"], ["wt-t3-one", "t3code"], ["mcplayer-proxy-p1", "mcplayer-proxy"],
    ["golems-dashboard-lab", "golems-dashboard"], ["t3code-redesign-mock-a", "t3code-redesign-mock"],
    ...["golems-dashboard", "golems-rig", "mcplayer-proxy", "t3code-redesign-mock", "VoiceLayer-Lab",
      "wt-t3-", "(other)", "golems2-lab", "another-lab"].map(name => [name, name]),
  ];
  expect(cases.map(([name]) => answer([row(name)]).rows[0].project)).toEqual(cases.map(([, home]) => home));
});

test("two copies join their home with the same daily, model, agent and location totals", () => {
  const rows = [row("golems", 11), { ...row("golems-alpha", 23), period: yesterday },
    { ...row("golems-beta", 37), client: "codex-desktop", harness: "codex", model: "gpt-6.1-sol" }];
  const { rows: separate, ...before } = answer(rows.map((r, i) => ({ ...r, project: "independent-" + i })));
  const { rows: joined, ...after } = answer(rows);
  expect(separate).toHaveLength(3);
  expect(after).toEqual(before);
  expect(after.total.tokens).toBe(71);
  expect(after.periods.map(p => p.tokens)).toEqual([23, 48]);
  for (const groups of [after.agents, after.locations, after.models])
    expect(groups.reduce((sum, g) => sum + g.tokens, 0)).toBe(71);
  expect(joined).toMatchObject([{ project: "golems", tokens: 71, messages: 3, agents: { claude: 34, codex: 37 },
    locations: { terminal: 34, desktop: 37 }, models: { "claude-opus-5": 34, "gpt-6.1-sol": 37 } }]);
});

test("Claude routing and legacy spend rank combined projects and keep both Fable counts", () => {
  const hub = (project: string, tokens: number) => ({ project, tokens: String(tokens), requests: "2", newest: now,
    fable_tokens: "1", family_fable_tokens: "2", opus_tokens: String(tokens - 2) });
  const result = spend([hub("golems-rig", 9), hub("golems", 6), hub("golems-test", 5)], now);
  expect(result.total).toBe(20);
  expect(result.rows.map(r => r.project)).toEqual(["golems", "golems-rig"]);
  expect(result.rows[0]).toMatchObject({ tokens: 11, requests: 4, fable_tokens: 2, family_fable_tokens: 4, opus_tokens: 7 });
});

test("a thread label shows its home while the copy target stays the session", () => {
  expect(threadName({ machine: "m1", session_id: "example", project: "tokenlayer-refs" }, new Map()))
    .toMatchObject({ title: "Claude Code in tokenlayer", copy: { kind: "session", value: "example" } });
});
