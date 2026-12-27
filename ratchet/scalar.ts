import type { ClickHouse } from '../src/lib/clickhouse';

/** The one number a query answers with. An empty answer is no reading: Number('') is 0, and 0 is good in a row with a maximum. */
export async function readScalar(ch: Pick<ClickHouse, 'exec'>, sql: string): Promise<number> {
  const text = (await ch.exec(sql)).trim();
  return text === '' ? NaN : Number(text);
}
