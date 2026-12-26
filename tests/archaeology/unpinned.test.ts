import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dryRun, manifest, sha256, type Inventory } from "../../src/archaeology/pipeline";

const first = Buffer.from('{"sessionId":"one","type":"user"}\n');
const other = Buffer.from('{"sessionId":"one","type":"assistant"}\n');
function live(member_path: string, data: Buffer): Inventory {
  return { machine: "m4", source_kind: "live", container: "", member_path, session_id: "one",
    harness: "claude", bytes: String(data.length), lines: String(data.toString().split("\n").length - 1),
    first_ts: "", last_ts: "", cwd: "/repo", sha256: "", mtime: "" };
}

for (const relation of ["prefix", "divergent"]) {
  test("empty pins preserve " + relation + " live copies", async () => {
    const full = Buffer.concat([first, other]), short = relation === "prefix" ? first : other;
    const [a, b] = manifest([live("/live/full.jsonl", full), live("/live/short.jsonl", short)], [], { m4: ["/live"] });
    const report = await dryRun([a, b], {
      existing: [["m4", "one", a.member_path, sha256(first), 1], ["m4", "one", a.member_path, sha256(other), 1],
        ["m4", "one", b.member_path, sha256(short), 1]],
      // A prefix read first must be relabelled. A divergent shorter copy must survive final selection.
      order: (async function* () { yield* relation === "prefix" ? [b, a] : [a, b]; })(),
      read: async e => (async function* () { yield e === a ? full : short; })(),
    });
    expect(report.divergent_streams).toBe(relation === "prefix" ? 0 : 1);
    expect(a).toMatchObject({ status: "unpinned", sha256: "", selected: true, relation: "canonical_verified" });
    expect(b).toMatchObject({ status: "unpinned", sha256: "", selected: relation === "divergent", relation });
  });
}

test("dry-run report and summary count only covered unpinned copies", () => {
  mkdirSync(".local", { recursive: true });
  const dir = realpathSync(mkdtempSync(".local/unpinned-")), out = join(dir, "out");
  const inventory = join(dir, "inventory.tsv"), roots = join(dir, "roots.json"), existing = join(dir, "existing.tsv");
  const rows = ["covered", "uncovered", "pinned"].map(name => live(join(dir, name + ".jsonl"), first));
  rows[2].sha256 = sha256(first);
  for (const row of rows) writeFileSync(row.member_path, first);
  writeFileSync(inventory, [Object.keys(rows[0]), ...rows.map(row => Object.values(row))].map(r => r.join("\t")).join("\n") + "\n");
  writeFileSync(roots, JSON.stringify({ m4: [dir] }));
  writeFileSync(existing, "machine\tsession_id\tpath\tgeneration\tcontent_hash\tcount\n" +
    [rows[0], rows[2]].map(r => ["m4", "one", r.member_path, "g", sha256(first), 1].join("\t") + "\n").join(""));
  const cli = Bun.spawnSync([process.execPath, "src/archaeology/main.ts", "--inventory", inventory,
    "--roots", roots, "--existing", existing, "--out", out], { env: { USER: "fixture" } });
  expect(cli.exitCode).toBe(2);
  const report = JSON.parse(readFileSync(join(out, "dry-run.json"), "utf8"));
  // The egress filter masks the sessions field in the text summary.
  const summary = cli.stdout.toString().match(/"unpinned":(\d+)[,}]/);
  expect([report.unpinned, summary?.[1]]).toEqual([1, "1"]);
});
