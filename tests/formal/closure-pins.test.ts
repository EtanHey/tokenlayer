import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, root)), "utf8");
const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

test("history conformance binding matches its reviewed closure pin", () => {
  const closure = JSON.parse(read("formal/ci/closure.json"));
  expect(sha256(read("formal/history-conformance/bind.ts")))
    .toBe(closure.lanes.s2.consumers["formal/history-conformance/bind.ts"]);
});

test("closure identity matches the launcher without changing its normalized consumer pin", () => {
  const bytes = read("formal/ci/closure.json");
  const closure = JSON.parse(bytes);
  const launcher = read("formal/ci/run.py");
  const pattern = /^CLOSURE_SHA256 = '([0-9a-f]{64})'$/m;
  expect(launcher.match(pattern)?.[1]).toBe(sha256(bytes));
  expect(sha256(launcher.replace(pattern, `CLOSURE_SHA256 = '${"0".repeat(64)}'`)))
    .toBe(closure.shared.consumers["formal/ci/run.py"]);
});
