import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifySource } from "../../scripts/history/source";
import { dryRun, manifest, sha256 } from "../../src/archaeology/pipeline";
import { project } from "../../src/metadata/run";

const owner = "00000000-0000-4000-8000-000000000001";
const parent = "00000000-0000-4000-8000-000000000002";
const header = (id: string) => JSON.stringify({ type: "session_meta", payload: { id } }) + "\n";
const dirs: string[] = [];
function scratch() {
  mkdirSync(".local", { recursive: true });
  const dir = realpathSync(mkdtempSync(".local/verification-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

function verify(raw: string, name = owner) {
  const dir = scratch(), path = join(dir, `rollout-${name}.jsonl`);
  const bytes = Buffer.from(raw), hash = sha256(bytes);
  writeFileSync(path, bytes);
  return verifySource({ path, kind: "codex", sessionId: owner, physicalSha256: hash,
    decodedSha256: hash, decodedBytes: bytes.length, prefixBytes: bytes.length, prefixSha256: hash },
    [{ kind: "codex", dir }]);
}

test("only the first Codex header after markers owns the rollout", async () => {
  await expect(verify("{}\n" + header(owner) + header(parent))).resolves.toBeFunction();
  await expect(verify(header(parent) + header(owner))).rejects.toThrow("native Codex identity mismatch");
  await expect(verify('{"type":"session_meta"}\n' + header(owner))).rejects.toThrow("native Codex identity mismatch");
});

test("an earlier UUID in the filename cannot stand in for the final UUID", async () => {
  await expect(verify(header(owner), `${owner}-${parent}`)).rejects.toThrow("native Codex identity mismatch");
});

const bytes = Buffer.from(header(owner)), hash = sha256(bytes);
for (const [pin, status] of [[hash, "verified"], ["bogus", "source_changed"],
  ["0".repeat(64), "source_changed"], ["", "unpinned"], ["note=dataless", "needs_fetch_or_export"]] as const) {
  test(`inventory pin ${pin.slice(0, 6) || "(empty)"} yields ${status}`, async () => {
    const path = `/live/rollout-${owner}.jsonl`;
    const entries = manifest([{ machine: "m4", source_kind: "live", container: "", member_path: path,
      session_id: owner, harness: "codex", bytes: String(bytes.length), lines: "1", first_ts: "",
      last_ts: "", cwd: "", sha256: pin, mtime: "" }], [], { m4: ["/live"] });
    let reads = 0;
    const report = await dryRun(entries, { existing: [["m4", owner, path, hash, 1]],
      read: async () => { reads++; return (async function* () { yield bytes; })(); } });
    const changed = status === "source_changed" ? 1 : 0;
    const held = status === "needs_fetch_or_export" ? 1 : 0;
    expect(entries[0].status).toBe(status);
    expect(report).toMatchObject({ blocked_live: changed + held, source_changed: changed, skip_live: 1 - changed - held });
    expect(entries[0].sha256).toBe(pin);
    expect(reads).toBe(held ? 0 : changed ? 1 : 2);
  });
}

test("a pinned empty projection cannot claim observed continuity", async () => {
  for (const raw of [header(owner), ""]) {
    const dir = scratch(), path = join(dir, "input.jsonl"), inputSha256 = sha256(Buffer.from(raw));
    writeFileSync(path, raw);
    const source = { path, inputSha256, provider: "codex", format: "raw", admission: "synthetic",
      custodyMachine: "test", originMachine: "test", originProof: "fixture", containerDriveId: "NOT_APPLICABLE",
      containerHash: "NOT_APPLICABLE", memberPath: "input.jsonl", memberHash: inputSha256, physicalRepresentationHash: inputSha256 };
    const file = join(dir, "manifest.json");
    writeFileSync(file, JSON.stringify({ version: 1, scope: "synthetic", maxOutputRows: 5, sources: [source] }));
    const receipt = await project(file, join(dir, "out"));
    expect(receipt.status).toBe(raw ? "SCOPED_PROJECTION_COMPLETE" : "UNRESOLVED");
    expect(receipt.sources[0].continuity).toBe(raw ? "OBSERVED" : "UNKNOWN");
    if (!raw) expect(receipt.sources[0].unresolved).toContain("OWNING_HEADER_UNKNOWN");
  }
});
