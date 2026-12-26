import { expect, test } from 'bun:test';
// @ts-expect-error untyped ratchet guard
import { checkRows, raisedFloor } from '../../ratchet/guard.mjs';
// @ts-expect-error untyped ratchet judge
import { parseRows } from '../../ratchet/table.mjs';

const row = {
  id: 'count', metric: 'count', kind: 'unit', runner: 'ci', direction: 'min',
  ceiling: 15, command: 'cat count', timeout_s: 10,
};

test('a longer timeout requires the label and exact line, a shorter timeout needs neither', () => {
  const longer = { ...row, timeout_s: 600 };
  const labels = [{ name: 'ratchet-change' }];
  const body = 'ratchet-change: count timeout_s=600';
  expect(() => checkRows([row], [longer])).toThrow(body);
  for (const pull_request of [{ labels }, { body }, { labels, body: 'ratchet-change: count timeout_s=60' }]) {
    expect(() => checkRows([row], [longer], { pull_request })).toThrow(body);
  }
  expect(() => checkRows([row], [longer], { pull_request: { labels, body } })).not.toThrow();
  expect(() => checkRows([row], [{ ...row, timeout_s: 9 }])).not.toThrow();
});

test('two different commands cannot share a row id', () => {
  const second = { ...row, id: 'other', command: 'cat other' };
  expect(parseRows({ schema: 1, rows: [row, second] })).toEqual([row, second]);
  expect(() => parseRows({ schema: 1, rows: [row, { ...second, id: row.id }] })).toThrow('invalid row count');
});

test('the raised floor rounds down to hundredths', () => {
  expect(raisedFloor(15, 25.01)).toBe(20);
});
