import { expect, test } from 'bun:test';
import { replaceService, withPausedSidecars } from '../../scripts/deploy/launchd';

const labels = ['com.tokenlayer.ship', 'com.tokenlayer.drain'];
for (const stop of [0, 36, null]) for (const start of [36, null]) {
  test(`old registration cannot prove restoration after bootout ${stop} and bootstrap ${start}`, async () => {
    const command = ([op]: string[]) => ({ status: op === 'bootout' ? stop : op === 'bootstrap' ? start : 0, stderr: '' });
    const failure = await withPausedSidecars(async () => { throw Error('unexpected work'); }, '/owned', command, async () => {})
      .catch(err => err);
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.message).toBe('failed to restore stopped sidecars; rerun setup.sh ship m1');
    expect(failure.errors.map((e: Error) => e.message)).toEqual([
      'teardown com.tokenlayer.ship timed out after 40 checks', 'bootstrap com.tokenlayer.ship failed',
    ]);
  });
}
for (const last of [113, 0, null]) test(`replacement rechecks after unreadable teardown, final status ${last}`, async () => {
  let prints = 0, boots = 0;
  const command = ([op]: string[]) => {
    if (op === 'bootstrap') boots++;
    return { status: op !== 'print' || ++prints === 1 ? 0 : prints <= 4 ? null : last, stderr: '' };
  };
  const result = replaceService('test', 'test.plist', command, async () => {});
  if (last === 113) await result;
  else await expect(result).rejects.toThrow(/may now be stopped.*setup.sh/);
  expect(boots).toBe(last === 113 ? 1 : 0);
});
for (const stuck of labels) test(`successful bootout restores ${stuck} after teardown timeout`, async () => {
  const stopped = new Set<string>(), restored: string[] = [], waits: number[] = [];
  let worked = false;
  const command = (args: string[]) => {
    const label = args.at(-1)!.split('/').pop()!.replace('.plist', '');
    if (args[0] === 'bootout') stopped.add(label);
    if (args[0] === 'bootstrap') restored.push(label);
    return { status: args[0] === 'print' && stopped.has(label) && label !== stuck ? 113 : 0, stderr: '' };
  };
  await expect(withPausedSidecars(async () => { worked = true; }, '/owned', command, async ms => { waits.push(ms); }))
    .rejects.toThrow(`teardown ${stuck} timed out after 40 checks`);
  expect(worked).toBe(false);
  expect(waits).toEqual(Array(40).fill(250));
  expect(restored).toEqual(labels.slice(0, labels.indexOf(stuck) + 1));
});
for (const failed of labels) test(`failed bootout of ${failed} does not invent a stopped service`, async () => {
  const stopped = new Set<string>(), restored: string[] = [];
  const command = (args: string[]) => {
    const label = args.at(-1)!.split('/').pop()!.replace('.plist', '');
    if (args[0] === 'bootout' && label === failed) return { status: 1, stderr: 'owned refusal' };
    if (args[0] === 'bootout') stopped.add(label);
    if (args[0] === 'bootstrap') restored.push(label);
    return { status: args[0] === 'print' && stopped.has(label) ? 113 : 0, stderr: '' };
  };
  await expect(withPausedSidecars(async () => { throw Error('must not work'); }, '/owned', command, async () => {}))
    .rejects.toThrow(`bootout ${failed} failed`);
  expect(restored).toEqual(labels.slice(0, labels.indexOf(failed)));
});
for (const primary of [Error('owned teardown failure'), undefined, null, false, 0, '', {}]) {
  test('teardown primary and every restoration failure retain order and reference', async () => {
    const stopped = new Set<string>(), restored: string[] = [];
    const errors = [Error('owned ship restore'), Error('owned drain restore')];
    const command = (args: string[]) => {
      const label = args.at(-1)!.split('/').pop()!.replace('.plist', '');
      if (args[0] === 'bootout') stopped.add(label);
      if (args[0] === 'bootstrap') { restored.push(label); throw errors[labels.indexOf(label)]; }
      return { status: args[0] === 'print' && stopped.has(label) && label === labels[0] ? 113 : 0, stderr: '' };
    };
    const failure = await withPausedSidecars(async () => { throw Error('must not work'); }, '/owned', command,
      async () => { throw primary; }).then(() => { throw Error('expected rejection'); }, err => err);
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors).toHaveLength(3);
    [primary, ...errors].forEach((err, i) => expect(failure.errors[i]).toBe(err));
    expect(restored).toEqual(labels);
  });
}
