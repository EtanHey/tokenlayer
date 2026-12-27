import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Keep generated logins outside the checkout, including during failed setup. */
export function temporaryHome() {
  const path = mkdtempSync(join(tmpdir(), "tokenlayer-home-"));
  return { path, [Symbol.dispose]() { rmSync(path, { recursive: true, force: true, maxRetries: 3 }); } };
}
