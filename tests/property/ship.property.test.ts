import { clickhouseBinary } from "../../src/lib/local-clickhouse";
import { registerRewriteTests } from "../support/ship-rewrites";

if (!clickhouseBinary()) throw new Error("property suite requires a real local ClickHouse binary");
registerRewriteTests("property");

import { expect, test } from "bun:test";
test("throwaway: this test fails on purpose", () => expect(1).toBe(2));
