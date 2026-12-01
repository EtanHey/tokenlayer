import { afterAll } from 'bun:test';
import { appendFileSync } from 'node:fs';
import { relative } from 'node:path';

/** File-local diagnostics for the CI hang investigation; keep existing test/hook deadlines. */
export function traceFileTiming(path: string): void {
  const started = performance.now();
  console.error(`[tokenlayer tests] BEGIN ${path}`);
  afterAll(() => {
    const ms = Math.round(performance.now() - started);
    console.error(`[tokenlayer tests] END ${path} ${ms}ms`);
    const output = process.env.TOKENLAYER_TEST_TIMING_FILE;
    const suite = process.env.TOKENLAYER_CH_TIMING_LABEL;
    if (!output || (suite !== 'base' && suite !== 'candidate')) return;
    try { appendFileSync(output, `${suite} ${relative(process.cwd(), path)} ${ms}ms\n`); }
    catch { console.error('[tokenlayer tests] file timing unavailable'); }
  });
}
