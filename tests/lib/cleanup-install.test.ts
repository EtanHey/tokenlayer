import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Step = { name: string; run: string; env: { CH_RELEASE: string; CH_BUILD: string } };
const { jobs } = Bun.YAML.parse(readFileSync(".github/workflows/test.yml", "utf8")) as {
  jobs: Record<string, { steps: Step[] }>;
};

// An empty search directory keeps even a missing stub from reaching the network.
const commands = `
mkdir() { /bin/mkdir "$@"; }
curl() {
  case "$2" in
    "https://packages.clickhouse.com/tgz/stable/$PACKAGE") stage=package ;;
    "https://packages.clickhouse.com/tgz/stable/$PACKAGE.sha512") stage=digest ;;
    *) return 90 ;;
  esac
  echo "$stage"
  [[ $SCENARIO != "$stage" ]] || return 22
  echo payload > "\${2##*/}"
}
sha512sum() {
  echo checksum
  [[ $1 == -c && $2 == "$PACKAGE.sha512" && -f $2 && -f $PACKAGE ]] || return 91
  [[ $SCENARIO != checksum ]]
}
tar() {
  echo extract
  [[ $1 == -xzf && $2 == "$PACKAGE" && $3 == --strip-components=3 &&
     $4 == "\${PACKAGE%-amd64.tgz}/usr/bin/clickhouse" ]] || return 92
  echo partial > clickhouse
  [[ $SCENARIO != extract ]] || return 2
  echo complete > clickhouse
}
rm() {
  echo cleanup
  [[ $1 == -- && $2 == "$PACKAGE" && $3 == "$PACKAGE.sha512" ]] || return 93
  /bin/rm "$@"
}
`;

const stages = ["package", "digest", "checksum", "extract", "cleanup"];
const cases = [
  ["success", 0, 5], ["package", 22, 1], ["digest", 22, 2],
  ["checksum", 1, 3], ["extract", 2, 4], ["path", 1, 5],
] as const;

for (const job of ["test-parallel", "test-serial"]) {
  const step = jobs[job].steps.find(s => s.name === "Install ClickHouse for required integrations");
  if (!step) throw new Error(`Missing installer in ${job}`);
  for (const [scenario, status, count] of cases) test(`${job} ClickHouse install: ${scenario}`, () => {
    const root = mkdtempSync(join(tmpdir(), "cleanup-install-"));
    const bin = join(root, "clickhouse-bin");
    const path = join(root, scenario === "path" ? "missing/github-path" : "github-path");
    const previous = "/previous/bin\n";
    try {
      if (scenario === "success") writeFileSync(path, previous);
      const { CH_RELEASE, CH_BUILD } = step.env;
      const result = spawnSync("/bin/bash", ["--noprofile", "--norc"], {
        input: commands + step.run, cwd: root, encoding: "utf8",
        env: {
          PATH: join(root, "no-tools"), RUNNER_TEMP: root, CH_RELEASE, CH_BUILD,
          PACKAGE: `clickhouse-common-static-${CH_RELEASE}.${CH_BUILD}-amd64.tgz`,
          SCENARIO: scenario, GITHUB_PATH: path,
        },
      });
      const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : null;
      const observed = { status: result.status, trace: result.stdout.trim().split("\n"),
        published: read(path), program: read(join(bin, "clickhouse")) };
      expect(observed).toEqual({
        status, trace: stages.slice(0, count),
        published: scenario === "success" ? previous + bin + "\n" : null,
        program: scenario === "extract" ? "partial\n" : count === 5 ? "complete\n" : null,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
