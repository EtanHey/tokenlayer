import type { LocalClickHouse } from "../../src/lib/local-clickhouse";

/** Reset an owned throwaway server before seeding the next integration case. */
export async function dropThrowawayTokenlayerDatabase(local: LocalClickHouse): Promise<void> {
  await local.client.exec("DROP DATABASE IF EXISTS tokenlayer SYNC");
}
