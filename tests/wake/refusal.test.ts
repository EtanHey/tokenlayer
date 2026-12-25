import { expect, test } from "bun:test";
import { duration, hubRefusal } from "../../src/wake/refusal";

// The texts are the real Claude Code's, printed for the real hub 8.1.37 with invented accounts.
const all = "All credentials for model claude-opus-5-6 are cooling down via provider claude (last error: rate_limit_error: This request would exceed your account's rate limit.) (retry after 14h9m31s)";
const own = "This request would exceed your account's rate limit. (retry after 13h53m26s)";
const dead = "auth_unavailable: no auth available (providers=claude, model=claude-opus-5-6; blocked: quota cooldown (1), other (1); last upstream error: rate_limit_error: limit); check Claude auth/key session and cooldown state via /v0/management/auth-files";

test("the three forms of the hub's refusal", () => {
  const wait = (14 * 3600 + 9 * 60 + 31) * 1000;
  expect(hubRefusal(`API Error: Request rejected (429) · ${all}`, "api_error_429")).toEqual({ status: 429, model: "claude-opus-5-6", waitMs: wait });
  expect(hubRefusal(`Failed to authenticate. API Error: 401 ${all}`, "api_error_401")).toEqual({ status: 401, model: "claude-opus-5-6", waitMs: wait });
  expect(hubRefusal(`API Error: 503 ${dead}. This is a server-side issue, usually temporary`, "api_error_503")).toEqual({ status: 503, model: "claude-opus-5-6" });
});
test("the request that uses the account up: the provider's words with the hub's wait after them", () => {
  const waitMs = (13 * 3600 + 53 * 60 + 26) * 1000;
  expect(hubRefusal(`API Error: Request rejected (429) · ${own}`, "api_error_429")).toEqual({ status: 429, waitMs });
  expect(hubRefusal(`Failed to authenticate. API Error: 401 ${own}`, "api_error_401")).toEqual({ status: 401, waitMs });
});
test("anything else is not the hub's refusal", () => {
  for (const [text, code] of [
    ["API Error: Request rejected (429) · This request would exceed your account's rate limit.", "api_error_429"], // A direct account.
    ["Failed to authenticate. API Error: 401 Invalid authentication credentials", "api_error_401"],
    ["API Error: 503 upstream connect error", "api_error_503"],
    ["API Error: 500 Internal server error", "api_error_500"],
    [`API Error: Request rejected (429) · ${all}`, "api_error_401"], // T3 disagrees.
    [`API Error: Request rejected (429) · ${all}`, null],
    [`The hub said: API Error: Request rejected (429) · ${all}`, "api_error_429"], // An agent quoting one.
    [undefined, "api_error_429"],
  ] as const) expect(hubRefusal(text, code)).toBeUndefined();
});
test("the hub's durations", () => {
  expect(["1m5s", "45s", "14h9m31s", "1.5s", "500ms", "2h0m0s"].map(duration)).toEqual([65_000, 45_000, 50_971_000, 1500, 500, 7_200_000]);
});
