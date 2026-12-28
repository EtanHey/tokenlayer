import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

  test(`${job} restores verified replacements before legacy and saves only fresh packages`, () => {
    expect(env).toMatchObject({ CH_RELEASE: "26.10.3", CH_BUILD: "7" });
    expect(version).toBe([env.CH_RELEASE, env.CH_BUILD].join("."));
    const pin = "${{ env.CH_RELEASE }}.${{ env.CH_BUILD }}";
    const sha = "0057852bfaa89a56745cba8c7296529d2fc39830";
    const path = "${{ runner.temp }}/clickhouse-common-static-" + pin + "-amd64.tgz";
    const legacy = `cleanup-ch-${pin}-amd64-tgz-v1`;
    const prefix = `cleanup-ch-${pin}-amd64-tgz-verified-`;
    const key = prefix + "${{ github.run_id }}-${{ github.run_attempt }}";
    expect(steps[index - 1]).toEqual({
      uses: `actions/cache/restore@${sha}`,
      with: { path, key, "restore-keys": `${prefix}\n${legacy}\n` },
    });
    expect(steps[index + 1]).toEqual({
      uses: `actions/cache/save@${sha}`,
      if: "steps.clickhouse.outputs.fresh == 'true'",
      with: { path, key },
    });
    expect(install).toHaveProperty("id", "clickhouse");
    expect(install).not.toHaveProperty("if");
  });

  for (const state of ["miss", "hit", "symlink", "directory", "corrupt", "bad download", "bad replacement", "digest unavailable"]) {
    test(`${job} ClickHouse package ${state}`, () => {
      const root = mkdtempSync(join(tmpdir(), "cleanup cache-"));
      try {
        const archive = join(root, pkg);
        const path = join(root, "path");
        const output = join(root, "output");
        if (state === "symlink") symlinkSync("missing", archive);
        if (state === "directory") mkdirSync(archive);
        const invalid = state === "symlink" || state === "directory";
        const cold = state === "miss" || state === "bad download";
        const retry = state === "corrupt" || state === "bad replacement";
        if (!invalid && !cold) writeFileSync(archive, state);
        const valid = state === "miss" || state === "hit" || state === "corrupt";
        const result = Bun.spawnSync(["/bin/bash", "-s"], {
          cwd: root,
          env: { ...effective, RUNNER_TEMP: root, GITHUB_PATH: path, GITHUB_OUTPUT: output, PATH: "/usr/bin:/bin" },
          stdin: Buffer.from(`
curl() {
  file=\${2##*/}
  echo "curl $file"
  if [[ "$file" == "$pkg" ]]; then
    [[ ! -e "$pkg" && ! -e "$RUNNER_TEMP/$pkg" ]] || exit 2
    echo "${state.startsWith("bad") ? "corrupt" : "hit"}" > "$file"
  else
    ${state === "digest unavailable" ? "return 22" : 'echo digest > "$file"'}
  fi
}
sha512sum() {
  echo verify
  [[ -f "$2" && $(cat "$pkg") == hit ]]
}
tar() { echo extract; touch clickhouse; }
${install.run}`),
        });
        const trace = result.stdout.toString().trim().split("\n").filter(Boolean);
        expect(trace).toEqual(invalid ? [] : [
          ...(cold ? [`curl ${pkg}`] : []), `curl ${pkg}.sha512`,
          ...(state === "digest unavailable" ? [] : ["verify"]),
          ...(retry ? [`curl ${pkg}`, "verify"] : []), ...(valid ? ["extract"] : []),
        ]);
        expect(existsSync(output) ? readFileSync(output, "utf8") : "").toBe(valid && state !== "hit" ? "fresh=true\n" : "");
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
