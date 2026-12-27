import { test } from "bun:test";

// Only on the throwaway proof branch: a new file that the base's judge has never seen.
test("a new file runs in exactly one phase", () => {});
