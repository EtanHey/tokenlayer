import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error untyped ratchet guard
import { checkRows } from "../../ratchet/guard.mjs";

// `ci` is the only check that main requires, so it must stand for every other job of the workflow, and the judge
// must read each suite result from the job that made it. `problems` says what is wrong with a workflow's text;
// the broken copies below show that each of its rules can fail.
type Step = Record<string, unknown> & { name?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type Job = Record<string, unknown> & { needs?: string | string[]; if?: string; env?: Record<string, string>; outputs?: Record<string, string>; steps: Step[] };

const text = readFileSync(".github/workflows/ci.yml", "utf8");
const sensors = ["/sys/class/hwmon", "/sys/class/thermal", "/sys/devices/system/edac"];
function startsClickHouse({ run = "" }: Step) {
  return run.split(/\n|&&|;/).some(part => {
    const command = part.trim().replace(/^(?:\w+=\S+\s+)+/, "").replace(/^timeout\s+(?:-\S+\s+)*\S+\s+/, "");
    return /^(?:bun (?:run test\b|test\b|scripts\/test-temp-cleanup\.ts)|node .*ratchet\/(?:ci-unit-suite|table)\.mjs|(?:\S*\/)?clickhouse(?:-server)?\b)/.test(command);
  });
}
function sensorLoop({ run = "", ...step }: Step) {
  const before = run.split(/^for sensor in /m)[0]!;
  if ("if" in step || (before.match(/^\s*if\b/gm)?.length ?? 0) !== (before.match(/^\s*fi\b/gm)?.length ?? 0)) return;
  return run.match(/^for sensor in [\s\S]*?^done$/m)?.[0];
}
test("wrapped starts count and a conditional sensor loop does not", () => {
  for (const run of ["N=20 bun test ./a.test.ts", "timeout 5m bun test", "bun run typecheck && bun test", "true; bun test"])
    expect(startsClickHouse({ run }), run).toBe(true);
  expect(sensorLoop({ run: "if false; then\nfor sensor in x; do\n:\ndone\nfi" })).toBeUndefined();
});
const workflowFiles = readdirSync(".github/workflows", { withFileTypes: true })
  .filter(entry => entry.isFile() && /\.ya?ml$/.test(entry.name));
for (const { name: file } of workflowFiles) test(`${file} hides sensors before each job's first ClickHouse start`, () => {
  const { jobs } = Bun.YAML.parse(readFileSync(join(".github/workflows", file), "utf8")) as { jobs: Record<string, Job> };
  const checked = new Set<string>();
  for (const [name, { steps = [] }] of Object.entries(jobs)) {
    const first = steps.findIndex(startsClickHouse);
    // A new installer with an unfamiliar launch command needs an explicit ordering check too.
    if (first < 0 && !steps.some(s => /pkg=["']?clickhouse-common-static/.test(s.run ?? ""))) continue;
    expect(first, name).toBeGreaterThanOrEqual(0);
    const loop = steps.slice(0, first).map(sensorLoop).find(Boolean);
    expect(loop, name).toBeDefined();
    if (checked.has(loop!)) continue;
    checked.add(loop!);
    // Refuse every mount, including the last one, under the runner's errexit setting.
    const result = Bun.spawnSync(["bash", "-eu", "-c", `sudo() {
      echo "$*" >&2
      printf 'denied\\r\\nreason\\n' >&2
      return 1
    }
    ${loop}`]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim().split("\n")).toEqual(sensors.map(path =>
      `::warning::Could not hide ${path} from ClickHouse: mount -t tmpfs -o ro,nosuid,nodev,noexec tmpfs ${path} denied reason`));
  }
  if (file === "ci.yml" || file === "test.yml") expect(checked.size).toBeGreaterThan(0);
});
const after = ["ci", "raise-floor"];
const suites = {
  "suite-main-parallel": ["base", "parallel"], "suite-main-browser": ["base", "browser"], "suite-main-serial": ["base", "serial-rest"],
  "suite-pr-parallel": ["candidate", "parallel"], "suite-pr-browser": ["candidate", "browser"], "suite-pr-serial": ["candidate", "serial-rest"],
};
const needs = (job: Job) => [job.needs ?? []].flat().sort();

/** Runs the script of the `ci` job for what GitHub would put into `needs`. */
function gate(ci: Job, context: string) {
  const [step] = ci.steps;
  const env = Object.fromEntries(Object.entries(step!.env!).map(([key, value]) => [key, value === "${{ toJSON(needs) }}" ? context : value]));
  return Bun.spawnSync(["bash", "-e", "-c", step!.run!], { env: { PATH: process.env.PATH!, ...env } }).exitCode === 0;
}

const [merge, ...parents] = ["a", "b", "c"].map((digit) => digit.repeat(40)) as [string, string, string];
/** Runs the script that tells main's jobs what to check out, with GitHub's answer about the merge commit. */
function mainCommit(step: Step, event: string, answer = JSON.stringify({ parents: parents.map((sha) => ({ sha })) })) {
  const github = `gh() { test "$1 $2 $3" = "api repos/o/r/git/commits/${merge} --jq" && jq -er "$4" <<<"$ANSWER"; }\nsleep() { :; }\n`;
  // A file, as on GitHub: Linux cannot open /dev/stdout again when it is the socket of a spawned process.
  const dir = mkdtempSync(join(tmpdir(), "main-commit-"));
  try {
    const output = join(dir, "output");
    const run = Bun.spawnSync(["bash", "-e", "-c", github + step.run!], { env: { PATH: process.env.PATH!, EVENT: event, ANSWER: answer, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: merge, GITHUB_OUTPUT: output } });
    return run.exitCode === 0 ? readFileSync(output, "utf8").match(/^sha=(.*)$/m)?.[1] : undefined;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function problems(yaml: string) {
  const { jobs, permissions, on } = Bun.YAML.parse(yaml) as { jobs: Record<string, Job>; permissions: unknown; on: { pull_request: { types: string[] } } };
  const found: string[] = [];
  const must = (ok: boolean, problem: string) => { if (!ok) found.push(problem); };
  const others = Object.keys(jobs).filter((name) => !after.includes(name)).sort();
  const { ci, property } = jobs as { ci: Job; property: Job };

  must(ci.if === "always()", "ci can be skipped");
  must(ci.name === "${{ (github.event_name == 'push' || github.base_ref == 'main') && 'ci' || 'ci (base is not main)' }}", "ci stands for a judge that is not main's");
  must(Bun.deepEquals(needs(ci), others), "ci does not wait for every job");
  const all = Object.fromEntries(others.map((name) => [name, { result: "success", outputs: { record: '"$(exit 0)"\n' } }]));
  must(gate(ci, JSON.stringify(all)), "ci is red although every job succeeded");
  for (const name of others) {
    for (const result of ["failure", "cancelled", "skipped", "", null])
      must(!gate(ci, JSON.stringify({ ...all, [name]: { result, outputs: {} } })), `ci is green with ${name}: ${result}`);
    const { [name]: _, ...rest } = all;
    must(!gate(ci, JSON.stringify(rest)), `ci is green without ${name}`);
  }
  for (const unreadable of ["", "{", "null", "{}", "[]"]) must(!gate(ci, unreadable), `ci is green for needs = ${unreadable}`);

  // The judge fetches current disclosures. A size label or review edit must not cancel and restart the suites.
  must(Bun.deepEquals(on.pull_request.types, ["opened", "synchronize", "reopened"]), "unexpected PR triggers");
  const readOnly = (rights: unknown) => Bun.deepEquals(rights, { contents: "read" });
  must(readOnly(permissions), "the workflow may write");
  for (const [name, job] of Object.entries(jobs)) {
    if (name === "ci") must(Bun.deepEquals(job.permissions, { contents: "read", "pull-requests": "read" }), "wrong judge permissions");
    else must(job.permissions === undefined || readOnly(job.permissions), `${name} may write`);
    if (name !== "ci") must(job.name === undefined, `${name} has another name for its check`);
    must(![job, ...job.steps].some((part) => "continue-on-error" in part), `${name} may fail without anyone noticing`);
    if (others.includes(name)) must(job.if === undefined, `${name} can be skipped`);
    // Every stage of jobs waits for free machines once more.
    if (others.includes(name)) must(job.needs === undefined, `${name} waits for another job`);
  }
  const propertySuite = property.steps.findIndex((step) => step.run === "bun run test:property");
  must(propertySuite >= 0, "the property suite does not run");

  const judge = ci.steps.find((step) => step.name === "Ratchet (trusted base versus this PR)")!;
  // The rows that need nothing from the suites are measured beside them, once this machine has nothing else to do.
  const measuring = property.steps.findIndex((step) => step.id === "measure"), measure = property.steps[measuring];
  must(measuring > propertySuite && property.steps.slice(measuring + 1).every((step) => step.if === "always()"), "the rows are not measured last");
  must(measure?.if === undefined, "measuring can be skipped");
  must(measure?.env?.RATCHET_BASE_REF === judge.env!.RATCHET_BASE_REF, "the rows are measured against another main than the judge's");
  must(Bun.deepEquals(property.outputs, { record: "${{ steps.measure.outputs.record }}" }), "property hands over something else");
  must(judge.env!.RATCHET_ROWS_RECORD === "${{ needs.property.outputs.record }}", "the judge does not take the measured rows from property");
  const checkout = ci.steps.findIndex(s => String(s.uses).startsWith("actions/checkout@"));
  const guard = ci.steps[checkout + 1];
  must(checkout >= 0 && checkout + 1 < ci.steps.indexOf(judge) && guard?.id === "main-history"
    && guard.if === "github.event_name == 'pull_request' && github.base_ref == 'main'"
    && !!guard.run?.includes("git rev-list --first-parent refs/remotes/origin/main"), "main history is not checked before policy");
  must(judge.if === undefined, "the judge can be skipped, or run after a red job");
  // Main is the first parent of GitHub's merge commit, for the judge and for the suite jobs.
  must(judge.env!.RATCHET_MEASURE_REF === "${{ github.event_name == 'pull_request' && format('{0}^1', github.sha) || github.sha }}", "the judge measures another main than the suite jobs");
  must(judge.env!.RATCHET_BASE_REF === judge.env!.RATCHET_MEASURE_REF, "the judge reads policy from another commit");
  must(Bun.deepEquals(others, [...Object.keys(suites), "property"].sort()), "the suite jobs are not the known ones");
  must(Object.keys(judge.env!).filter((name) => name.startsWith("RATCHET_SUITE_")).length === Object.keys(suites).length, "the judge gets too few or too many suite results");
  for (const [name, [side, phase]] of Object.entries(suites) as [string, [string, string]][]) {
    const job = jobs[name];
    if (!job) { must(false, `${name} is missing`); continue; }
    must(Bun.deepEquals(job.env, { SIDE: side, PHASE: phase }), `${name} runs something else`);
    must(job.outputs?.record === "${{ steps.suite.outputs.record }}", `${name} hands over something else`);
    must(judge.env![`RATCHET_SUITE_${side}_${phase}`.toUpperCase().replace("-", "_")] === `\${{ needs.${name}.outputs.record }}`, `the judge does not take ${side} ${phase} from ${name}`);
    const checkouts = job.steps.filter((step) => String(step.uses).startsWith("actions/checkout@"));
    must(checkouts.length === 1 && checkouts[0]!.with?.ref === "${{ env.SIDE == 'base' && steps.main.outputs.sha || '' }}", `${name} checks out something else`);
    const main = job.steps.find((step) => step.id === "main");
    must(main !== undefined && main.if === undefined && mainCommit(main, "pull_request") === parents[0] && mainCommit(main, "push") === merge
      && mainCommit(main, "pull_request", "") === undefined, `${name} takes another commit for main`);
    const suite = job.steps.find((step) => step.id === "suite");
    must(suite?.env?.RATCHET_BASE_REF === "${{ steps.main.outputs.sha }}", `${name} reads another runner`);
  }

  must(needs(jobs["raise-floor"]!).join() === "ci" && ci.outputs?.median === "${{ steps.ratchet.outputs.median }}" && judge.id === "ratchet",
    "raise-floor does not get the measured median");
  return found;
}

test("the judge accepts only bases on main's first-parent history", () => {
  const { jobs: { ci } } = Bun.YAML.parse(text) as { jobs: { ci: Job } };
  const script = ci.steps.find(s => s.id === "main-history")!.run!;
  const cwd = mkdtempSync(join(tmpdir(), "main-history-"));
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=someone@example.com", ...args], { cwd });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  try {
    git("init", "--template=");
    const tree = git("write-tree");
    const commit = (name: string, ...parents: string[]) =>
      git("commit-tree", tree, "-m", name, ...parents.flatMap(p => ["-p", p]));
    const base = commit("main");
    const stack = commit("stack", base);
    const head = commit("head", stack);
    const main = commit("later main", base, stack);
    git("update-ref", "refs/remotes/origin/main", main);
    git("merge-base", "--is-ancestor", stack, main);
    const run = (parent: string) => Bun.spawnSync(["bash", "-e", "-c", script], {
      cwd, env: { PATH: process.env.PATH!, GITHUB_SHA: commit("test merge", parent, head) },
    });
    expect(run(base).exitCode).toBe(0);
    for (const parent of [stack, commit("other branch", base)]) {
      const result = run(parent);
      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toContain("old base");
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

const disclosure = "ratchet-change: count removed";
const pr = { head: { sha: merge }, base: { ref: "main" }, labels: [{ name: "ratchet-change", id: 1 }], body: disclosure, title: "unused" };
for (const [name, answer, outcome] of [
  ["empty success", "", "unavailable"],
  ["two answers", JSON.stringify(pr) + "\n" + JSON.stringify(pr), "unavailable"],
  ["no answer", null, "unavailable"],
  ["another head", { ...pr, head: { sha: parents[0] } }, "stale"],
  ["label only", { ...pr, body: null }, "refused"],
  ["line only", { ...pr, labels: [] }, "refused"],
  ["both after two retries", pr, "accepted"],
] as const) test(`current PR disclosure with ${name}`, () => {
  const { jobs: { ci } } = Bun.YAML.parse(text) as { jobs: { ci: Job } };
  const step = ci.steps[1]!;
  expect(step.id).toBe("disclosure");
  expect(step.if).toBe("github.event_name == 'pull_request'");
  expect(step.env).toEqual({ GH_TOKEN: "${{ github.token }}", PR: "${{ github.event.number }}", HEAD_SHA: "${{ github.event.pull_request.head.sha }}" });
  const judge = ci.steps.find(s => s.id === "ratchet")!;
  expect(judge.env!.RATCHET_EVENT).toBe("${{ github.event_name }}");
  expect(judge.run).toContain('if test "${RATCHET_EVENT:-}" = pull_request; then\n    export GITHUB_EVENT_PATH="$RUNNER_TEMP/ratchet-pr.json"\n  fi\n  node "$trusted/ratchet/table.mjs"');
  const dir = mkdtempSync(join(tmpdir(), "disclosure-"));
  try {
    const github = `sleep() { :; }
      gh() {
        echo "$*" >> "$RUNNER_TEMP/calls"
        [[ $(wc -l < "$RUNNER_TEMP/calls") -eq 3 && "$ANSWER" != unavailable ]] || return 1
        printf '%s\\n' "$ANSWER"
      }\n`;
    const result = Bun.spawnSync(["bash", "-e", "-c", github + step.run], {
      env: { PATH: process.env.PATH!, GITHUB_REPOSITORY: "o/r", PR: "23", HEAD_SHA: merge, RUNNER_TEMP: dir, ANSWER: typeof answer === "string" ? answer : answer ? JSON.stringify(answer) : "unavailable" },
    });
    expect(readFileSync(join(dir, "calls"), "utf8")).toBe("api repos/o/r/pulls/23\n".repeat(3));
    if (outcome === "unavailable" || outcome === "stale") {
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout.toString()).toContain(outcome === "stale" ? "another head" : "Could not read");
      return;
    }
    if (typeof answer === "string") throw Error("unexpected disclosure");
    expect(result.exitCode).toBe(0);
    const event = JSON.parse(readFileSync(join(dir, "ratchet-pr.json"), "utf8"));
    expect(event).toEqual({ pull_request: { head: pr.head, base: pr.base, labels: answer!.labels.map(({ name }) => ({ name })), body: answer!.body } });
    const judgeRemoval = () => checkRows([{ id: "count" }], [], event);
    if (outcome === "accepted") judgeRemoval();
    else expect(judgeRemoval).toThrow(disclosure);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ci is green only when every other job ended with success, and each suite result comes from its own job", () => {
  expect(problems(text)).toEqual([]);
}, 20_000);

const historyStep = text.match(/^      - name: Check main history\n[\s\S]*?(?=^      - )/m)?.[0] ?? "";
const throughJudge = text.slice(text.indexOf(historyStep) + historyStep.length, text.indexOf("      - *clickhouse-phases", text.indexOf(historyStep)));
const measureStep = text.match(/^      - name: Measure the ratchet rows[\s\S]*?(?=^      - )/m)?.[0] ?? "";
const beforeMeasure = text.slice(text.indexOf("      - name: Full shipper property suite"), text.indexOf(measureStep));
for (const [name, before, broken, problem] of [
  ["the rows are measured before the property suite", beforeMeasure + measureStep, measureStep + beforeMeasure, "the rows are not measured last"],
  ["measuring is left out for some PRs", "        id: measure\n", "        id: measure\n        if: github.base_ref == 'main'\n", "measuring can be skipped"],
  ["the rows are measured against the event's base", "RATCHET_BASE_REF: ${{ github.event_name ==", "RATCHET_BASE_REF: ${{ github.event.pull_request.base.sha || github.event_name ==", "the rows are measured against another main than the judge's"],
  ["the measured rows are lost on the way", "record: '${{ steps.measure.outputs.record }}'", "record: ''", "property hands over something else"],
  ["the judge takes the measured rows from a suite", "ROWS_RECORD: ${{ needs.property.", "ROWS_RECORD: ${{ needs.suite-pr-serial.", "the judge does not take the measured rows from property"],
  ["the history check is missing", historyStep, "", "main history is not checked before policy"],
  ["any ancestor counts as main", "git rev-list --first-parent", "git merge-base --is-ancestor \"$first\"", "main history is not checked before policy"],
  ["history is checked after policy", historyStep + throughJudge, throughJudge + historyStep, "main history is not checked before policy"],
  ["ci is skipped after a red job", "    if: always()\n    # GitHub", "    # GitHub", "ci can be skipped"],
  ["a stacked PR reports the check that main requires", "|| github.base_ref == 'main'", "|| github.base_ref != ''", "ci stands for a judge that is not main's"],
  ["ci does not wait for the property suite", "needs: [property, ", "needs: [", "ci does not wait for every job"],
  ["a stage of jobs comes back", "    env: { SIDE: base, PHASE: parallel }\n", "    needs: property\n    env: { SIDE: base, PHASE: parallel }\n", "suite-main-parallel waits for another job"],
  ["the judge runs after a red job", "        id: ratchet\n", "        id: ratchet\n        if: always()\n", "the judge can be skipped, or run after a red job"],
  ["main is the PR's own commit", "'.parents[0].sha'", "'.parents[1].sha'", "suite-main-serial takes another commit for main"],
  ["only main resolves the parent", "        id: main\n", "        id: main\n        if: env.SIDE == 'base'\n", "suite-pr-parallel takes another commit for main"],
  ["the suite uses stale policy", "RATCHET_BASE_REF: ${{ steps.main.outputs.sha }}", "RATCHET_BASE_REF: ${{ github.event.pull_request.base.sha }}", "suite-pr-serial reads another runner"],
  ["the judge uses stale policy", "RATCHET_BASE_REF: *base-ref", "RATCHET_BASE_REF: ${{ github.event.pull_request.base.sha }}", "the judge reads policy from another commit"],
  ["ci accepts any end but a failure", '.result == "success"', '.result != "failure"', "ci is green with property: cancelled"],
  ["ci accepts a missing job", '(keys == ($expected | split(" ") | sort)) and ', "", "ci is green without property"],
  ["a red property suite is excused", "        timeout-minutes: 10\n", "        continue-on-error: true\n", "property may fail without anyone noticing"],
  ["the PR's count stands in for main's", "BASE_SERIAL_REST: ${{ needs.suite-main-serial.", "BASE_SERIAL_REST: ${{ needs.suite-pr-serial.", "the judge does not take base serial-rest from suite-main-serial"],
  ["main's job runs the PR's tree", "env: { SIDE: base, PHASE: serial-rest }", "env: { SIDE: candidate, PHASE: serial-rest }", "suite-main-serial runs something else"],
  ["two machines run the same half", "env: { SIDE: candidate, PHASE: browser }", "env: { SIDE: candidate, PHASE: serial-rest }", "suite-pr-browser runs something else"],
  ["the judge never hears of the browser phase", "          RATCHET_SUITE_CANDIDATE_BROWSER: ${{ needs.suite-pr-browser.outputs.record }}\n", "", "the judge gets too few or too many suite results"],
  ["ci does not wait for the browser phase", "suite-pr-browser, suite-pr-serial]", "suite-pr-serial]", "ci does not wait for every job"],
  ["main's jobs check out the PR", "          ref: ${{ env.SIDE == 'base' && steps.main.outputs.sha || '' }}\n", "", "suite-main-parallel checks out something else"],
  ["the judge reads main again", "RATCHET_MEASURE_REF: &base-ref ${{ github.event_name == 'pull_request' && format('{0}^1', github.sha) || github.sha }}", "RATCHET_MEASURE_REF: &base-ref origin/main", "the judge measures another main than the suite jobs"],
  ["a body edit starts the suites again", "synchronize, reopened]", "synchronize, reopened, edited]", "unexpected PR triggers"],
  ["a second job reports ci", "  property:\n    runs-on", "  property:\n    name: ci\n    runs-on", "property has another name for its check"],
  ["every job may write checks", "permissions:\n  contents: read\n", "permissions:\n  contents: read\n  checks: write\n", "the workflow may write"],
  ["one job may write", "permissions: { contents: read }", "permissions: { contents: write }", "raise-floor may write"],
  ["the median is lost on the way", "median: '${{ steps.ratchet.outputs.median }}'", "median: ''", "raise-floor does not get the measured median"],
] as const) test(`a workflow where ${name} is refused`, () => {
  expect(text.split(before)).toHaveLength(2);
  expect(problems(text.replace(before, () => broken))).toContain(problem);
}, 20_000);
