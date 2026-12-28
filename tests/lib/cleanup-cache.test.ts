import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Step = { uses?: string; with?: Record<string, string>; run?: string; env?: Record<string, string> };
const { env, jobs } = Bun.YAML.parse(readFileSync(".github/workflows/test.yml", "utf8")) as {
  env: Record<string, string>;
  jobs: Record<string, { env?: Record<string, string>; steps: Step[] }>;
};

for (const job of ["test-parallel", "test-serial"]) {
  const steps = jobs[job]!.steps;
  const index = steps.findIndex(step => step.run?.includes("pkg="));
  const install = steps[index]!;
  const effective = { ...env, ...jobs[job]!.env, ...install.env };
  const version = `${effective.CH_RELEASE}.${effective.CH_BUILD}`;
  const pkg = `clickhouse-common-static-${version}-amd64.tgz`;

  test(`${job} caches only the pinned package before verification`, () => {
    expect(env).toMatchObject({ CH_RELEASE: "26.10.3", CH_BUILD: "7" });
    expect(version).toBe([env.CH_RELEASE, env.CH_BUILD].join("."));
    const pin = "${{ env.CH_RELEASE }}.${{ env.CH_BUILD }}";
    expect(steps[index - 1]).toEqual({
      uses: "actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830",
      with: {
        path: "${{ runner.temp }}/clickhouse-common-static-" + pin + "-amd64.tgz",
        key: `cleanup-ch-${pin}-amd64-tgz-v1`,
      },
    });
    expect(install).not.toHaveProperty("if");
  });

  for (const state of ["miss", "hit", "symlink", "corrupt", "bad download"]) {
    test(`${job} ClickHouse package ${state}`, () => {
      const root = mkdtempSync(join(tmpdir(), "cleanup cache-"));
      try {
        const archive = join(root, pkg);
        const path = join(root, "path");
        if (state === "symlink") symlinkSync("missing", archive);
        if (state === "hit" || state === "corrupt") writeFileSync(archive, state);
        const download = state === "miss" || state === "bad download";
        const valid = state === "miss" || state === "hit";
        const result = Bun.spawnSync(["/bin/bash", "-s"], {
          cwd: root,
          env: { ...effective, RUNNER_TEMP: root, GITHUB_PATH: path, PATH: "/usr/bin:/bin" },
          stdin: Buffer.from(`
curl() {
  file=\${2##*/}
  echo "curl $file"
  echo "${state === "bad download" ? "corrupt" : "hit"}" > "$file"
}
sha512sum() {
  echo verify
  [[ -f "$2" && $(cat "$pkg") == hit ]]
}
tar() { echo extract; touch clickhouse; }
${install.run}`),
        });
        const trace = result.stdout.toString().trim().split("\n").filter(Boolean);
        expect(trace).toEqual(state === "symlink" ? [] : [
          ...(download ? [`curl ${pkg}`] : []), `curl ${pkg}.sha512`, "verify", ...(valid ? ["extract"] : []),
        ]);
        expect(result.exitCode === 0).toBe(valid);
        expect(existsSync(path)).toBe(valid);
        if (valid) {
          expect(readFileSync(path, "utf8")).toBe(join(root, "clickhouse-bin") + "\n");
          expect(existsSync(join(root, "clickhouse-bin", "clickhouse"))).toBe(true);
          expect(readFileSync(archive, "utf8").trim()).toBe("hit");
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}
