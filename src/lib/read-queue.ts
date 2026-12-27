import { ClickHouse } from "./clickhouse";

/** Leave two of the reader login's eight places for other programs. */
export class ReadQueue extends ClickHouse {
  private active = 0;
  private waiting = new Set<() => void>();

  constructor(private readonly client: ClickHouse) { super(client.config); }

  private read<T>(opts: AbortSignal | { signal?: AbortSignal } | undefined, run: () => Promise<T>) {
    const signal = opts instanceof AbortSignal ? opts : opts?.signal;
    return new Promise<T>((resolve, reject) => {
      const cancel = () => {
        this.waiting.delete(start);
        reject(signal?.reason);
      };
      const start = () => {
        this.waiting.delete(start);
        signal?.removeEventListener("abort", cancel);
        this.active++;
        // Convert synchronous throws to rejections too, without recursively draining the line.
        const invoke = async () => run();
        resolve(invoke().finally(() => {
          this.active--;
          this.waiting.values().next().value?.();
        }));
      };
      if (signal?.aborted) return cancel();
      if (this.active < 6) return start();
      this.waiting.add(start);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  override exec(sql: string, opts?: Parameters<ClickHouse["exec"]>[1]) {
    return this.read(opts, () => this.client.exec(sql, opts));
  }

  override queryJSON<T = Record<string, unknown>>(sql: string, opts?: Parameters<ClickHouse["queryJSON"]>[1]) {
    // The client's queryJSON calls its own exec. Charge the whole read just once.
    return this.read(opts, () => this.client.queryJSON<T>(sql, opts));
  }

  override insert(...args: Parameters<ClickHouse["insert"]>) {
    return this.client.insert(...args);
  }
}
