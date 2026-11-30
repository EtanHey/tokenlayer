import { afterAll } from 'bun:test';

/** File-local diagnostics for the CI hang investigation; keep existing test/hook deadlines. */
export function traceFileTiming(path: string): void {
  const started = performance.now();
  console.error(`[tokenlayer tests] BEGIN ${path}`);
  afterAll(() => {
    console.error(`[tokenlayer tests] END ${path} ${(performance.now() - started).toFixed(0)}ms`);
  });
}
