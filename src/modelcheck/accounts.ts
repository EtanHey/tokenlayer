import { labelHash } from "../lib/hash";
import { claude } from "../usage/recovery-transfer";

export const STALE_MS = 30 * 60_000;
type Account = {
  id: string; provider: string; auth_index?: string; account_type?: string; disabled?: boolean; priority?: number | null;
  status?: string; status_message?: string; requires_sign_in?: boolean; access_token_expires_at?: string;
  quota?: { observed_at?: string } | null;
};
export type Trouble = { id: string; title: string; details: string[] };

/** Labels, dates and numbers only: the hub's own error text and the account email never reach the inbox. */
export function troubles(files: Account[], now: number): Trouble[] {
  const live = files.filter(f => !f.disabled && f.status !== "disabled");
  const age = (f: Account) => now - Date.parse(f.quota?.observed_at ?? "");
  const found: Trouble[] = [];
  for (const f of live) {
    const name = f.provider.replace(/[^\w-]/g, "") + " " + labelHash(f.auth_index || f.id);
    const priority = "Hub priority " + Number(f.priority ?? 0) + ".";
    // Hubs before 8.1 have no requires_sign_in; they only report the refusal.
    if (f.requires_sign_in || (f.status === "error" && /\b401\b|unauthorized/i.test(f.status_message ?? ""))) {
      const expiry = Date.parse(f.access_token_expires_at ?? "");
      found.push({ id: "sign-in " + name, title: "ACCOUNT NEEDS SIGN-IN: " + name, details: [
        "The provider refuses this account, so the hub sends it no requests. " + priority,
        ...(Number.isFinite(expiry) ? ["Its token expires or expired at " + new Date(expiry).toISOString() + "."] : []),
        "Only the owner can sign it in again, on the hub.",
      ] });
      continue;
    }
    // Quota is read from served requests, so silence means trouble only while another Claude account is being read.
    const busy = live.some(o => o !== f && claude(o) && age(o) <= 5 * 60_000);
    if (claude(f) && busy && age(f) > STALE_MS) {
      found.push({ id: "stale " + name, title: "ACCOUNT STALE: " + name, details: [
        "No reading for " + Math.floor(age(f) / 60_000) + " minutes while another Claude account is in use. " + priority,
        "It may be refused, or routing may simply not use it.",
      ] });
    }
  }
  return found;
}
