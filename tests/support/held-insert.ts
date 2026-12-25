// An insert into session_events that runs until the test releases it. The way the shippers send it (rows in the body of an
// HTTP POST), with the body left open: the server waits for the rest, however fast or slow the machine is.
import { connect } from "node:net";
import type { ClickHouse } from "../../src/lib/clickhouse";

/** The server starts an insert (lists it, looks up its views) once it has max_query_size (256 KiB) of the body, or all of it. */
const FILLER = " ".repeat(2 ** 21) + "\n";

export type HeldInsert= { queryId: string; release: () => Promise<void> };

/** Resolves once `seenBy` finds the insert in system.processes. `release` sends the last row and waits for the server's answer. */
export async function holdInsert(ch: ClickHouse, rows: readonly object[], seenBy: ClickHouse = ch): Promise<HeldInsert> {
  if (rows.length < 2) throw new Error("holdInsert needs a row to send now and one to send at release");
  const url = new URL(ch.config.url), queryId = "held-insert-" + crypto.randomUUID();
  const params = new URLSearchParams({ query: "INSERT INTO tokenlayer.session_events FORMAT JSONEachRow", query_id: queryId,
    async_insert: "0", wait_end_of_query: "1", http_receive_timeout: "300" });
  const chunk = (row: object | string) => {
    const text = typeof row === "string" ? row : JSON.stringify(row) + "\n";
    return `${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n`;
  };
  const socket = connect(Number(url.port), url.hostname);
  let answer = "";
  const answered = new Promise<void>((resolve, reject) => {
    socket.on("data", data => { answer += data; });
    socket.on("error", reject);
    socket.on("close", () => resolve());
  });
  answered.catch(() => {}); // Reported by release; a test that failed earlier only stops its server.
  socket.write(`POST /?${params} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n` +
    `X-ClickHouse-User: ${ch.config.user}\r\nX-ClickHouse-Key: ${ch.config.password}\r\n\r\n` + rows.slice(0, -1).map(chunk).join("") + chunk(FILLER));
  for (const deadline = Date.now() + 20_000; ; await Bun.sleep(10)) {
    if ((await seenBy.exec(`SELECT count() FROM system.processes WHERE query_id = '${queryId}'`)).trim() === "1") break;
    if (Date.now() > deadline || socket.destroyed) { socket.destroy(); throw new Error("the held insert never ran"); }
  }
  return { queryId, release: async () => {
    socket.write(chunk(rows.at(-1)!) + "0\r\n\r\n");
    await answered;
    const failed = /^x-clickhouse-exception-code:.*|DB::Exception.{0,200}/im.exec(answer)?.[0];
    if (failed || !answer.startsWith("HTTP/1.1 200 ")) throw new Error(`the held insert failed: ${failed ?? answer.slice(0, 40)}`);
  } };
}
