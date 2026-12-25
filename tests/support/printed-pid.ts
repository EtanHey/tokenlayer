/**
 * The process number a child printed, or a thrown error. Read it through this before any `process.kill`: a child that
 * failed to start prints nothing, `Number("")` is 0, and a signal to 0 goes to the test runner's whole process group.
 */
export function printedPid(text: string): number {
  if (!/^[1-9]\d*$/.test(text.trim()) || Number(text) < 2) throw Error(`the child printed no process number: ${JSON.stringify(text)}`);
  return Number(text);
}
