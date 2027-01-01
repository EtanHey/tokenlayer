import {afterEach, expect, test} from 'bun:test';
import {appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {blockOf, emptyCache, keyEnds, keyOf, needed, readSpend, split, together, typedCredits, type Count} from '../../src/usage/api-credits';
import {deliveredBlock} from '../../src/dashboard/credits-source';
import {creditsBlock} from '../../src/usage/api-credits-m4';
import {queueVendorTransfer} from '../../src/usage/vendor-queue';

const DAY = 86_400_000, now = Math.floor(Date.now() / 1000) * 1000;
const iso = (ms: number) => new Date(ms).toISOString();
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, {recursive:true, force:true}); });
function scratch() { const dir = mkdtempSync(join(tmpdir(), 'api-credits-')); dirs.push(dir); return dir; }
const typed = (o: object = {}) => ({id:'a', service:'OpenAI', account:'name@example.com', key_files:['a.env'], usd:200, granted:iso(now - 10 * DAY), expires:iso(now + 10 * DAY), ...o});
const credits = (...list: object[]) => typedCredits(JSON.stringify({credits:list}));
const line = (at: number, usd: number, o: object = {}) => JSON.stringify({time:iso(at), vendor:'openai', key_file:'a.env', model:'m', purpose:'tests', status:200, usd, ...o}) + '\n';
/** Every line in the file of its own month. */
function write(dir: string, lines: string[]) {
  for (const text of lines) appendFileSync(join(dir, `api-${JSON.parse(text).time.slice(0, 7)}.jsonl`), text);
}
const spend = (dir: string, list: ReturnType<typeof credits>, cache = emptyCache()) => readSpend(dir, list, now, cache);
const left = (list: ReturnType<typeof credits>, count: Count) => Object.fromEntries(split(list, count).map(c => [c.id, c.left]));

test('of two credits for one key the one that ends first pays first, and what goes beyond it is the next one\'s', async () => {
  const dir = scratch(), turn = now - DAY, list = credits(
    typed({id:'new', granted:iso(turn), expires:iso(now + 30 * DAY)}), typed({id:'old', expires:iso(now + 2 * DAY)}));
  write(dir, [line(now - 5 * DAY, 150), line(turn + 1000, 30), line(now - 2000, 50), line(now - 1000, 7)]);
  expect(left(list, await spend(dir, list))).toEqual({old:0, new:200 - 37});
  expect(split(list, await spend(dir, list)).map(c => c.id)).toEqual(['old', 'new']);
});

test('what an ended credit paid for does not count on the next one, and a request that no credit covers counts nowhere', async () => {
  const dir = scratch(), list = credits(typed({id:'ended', expires:iso(now - DAY)}), typed({id:'next', granted:iso(now - 3 * DAY)}));
  write(dir, [line(now - 12 * DAY, 90), line(now - 2 * DAY, 40), line(now - 3600_000, 5), line(now - 3600_000, 60, {key_file:'other.env'})]);
  const kept = needed(list, now);
  expect(kept.map(c => c.id)).toEqual(['ended', 'next']);
  expect(left(kept, await spend(dir, kept))).toEqual({ended:160, next:195});
  expect(needed(credits(typed({id:'ended', expires:iso(now - 4 * DAY)}), typed({id:'next', granted:iso(now - 3 * DAY)})), now).map(c => c.id)).toEqual(['next']);
});

test('the first moment of a credit is in it, its end is not', async () => {
  const granted = now - 9 * DAY, expires = now - 4 * DAY, one = async (at: number) => {
    const dir = scratch(), list = credits(typed({granted:iso(granted), expires:iso(expires)}));
    write(dir, [line(at, 10)]);
    return left(list, await spend(dir, list)).a;
  };
  expect(await Promise.all([granted - 1, granted, expires - 1, expires].map(one))).toEqual([200, 190, 190, 200]);
});

test('the turn of a month loses nothing, and both Macs count together', async () => {
  const here = scratch(), there = scratch(), d = new Date(now - 5 * DAY), turn = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const list = credits(typed({granted:iso(turn - 2 * DAY)}));
  write(here, [line(turn - 1, 10), line(turn, 20)]);
  write(there, [line(turn + DAY, 30)]);
  const both = together(await spend(here, list), await spend(there, list));
  expect(left(list, both)).toEqual({a:140});
  expect(both.first).toBe(iso(turn - 1));
});

test('no folder and no file is nothing spent; a broken last line, a refused request and a useless amount count nothing', async () => {
  const dir = scratch(), list = credits(typed());
  expect(await spend(join(dir, 'none'), list)).toEqual({first:null, spent:[]});
  expect(await spend(dir, list)).toEqual({first:null, spent:[]});
  write(dir, [line(now - 5000, 12), line(now - 4000, 50, {rejected:true}), line(now - 3000, -5), line(now - 2000, 3)]);
  appendFileSync(join(dir, `api-${iso(now).slice(0, 7)}.jsonl`), line(now - 1000, 70).slice(0, 60));
  expect(left(list, await spend(dir, list))).toEqual({a:185});
});

test('a request that was not measured makes the left uncertain, in the next credit too when it goes beyond the first', async () => {
  const dir = scratch(), list = credits(typed({id:'old', usd:20, expires:iso(now + DAY)}), typed({id:'new'}));
  write(dir, [line(now - 9000, 15, {unmeasured:true})]);
  expect(split(list, await spend(dir, list)).map(c => [c.left, c.loose])).toEqual([[5, true], [200, false]]);
  write(dir, [line(now - 8000, 10)]);
  expect(split(list, await spend(dir, list)).map(c => [c.left, c.loose])).toEqual([[0, true], [195, true]]);
});

test('money spent before the count began is taken off once', async () => {
  const dir = scratch(), list = credits(typed({spent_before:{usd:30, at:iso(now - 2 * DAY)}}));
  write(dir, [line(now - 3 * DAY, 25), line(now - 2 * DAY, 4)]);
  const [credit] = split(list, await spend(dir, list));
  expect([credit!.left, credit!.since]).toEqual([166, iso(now - 2 * DAY)]);
  expect(credit!.spent).toEqual([{purpose:'tests', usd:4}]);
});

test('a month is read again only when its file changed', async () => {
  const dir = scratch(), list = credits(typed()), cache = emptyCache(), path = join(dir, `api-${iso(now).slice(0, 7)}.jsonl`);
  const at = new Date(now - 60_000);
  writeFileSync(path, line(now - 2000, 10)); utimesSync(path, at, at);
  expect(left(list, await spend(dir, list, cache))).toEqual({a:190});
  // The same size and time: a second read would see the other amount.
  writeFileSync(path, line(now - 2000, 90)); utimesSync(path, at, at);
  expect(left(list, await spend(dir, list, cache))).toEqual({a:190});
  appendFileSync(path, line(now - 1000, 1));
  expect(left(list, await spend(dir, list, cache))).toEqual({a:109});
  expect(left(credits(typed({granted:iso(now - 1500)})), await spend(dir, credits(typed({granted:iso(now - 1500)})), cache))).toEqual({a:199});
});

test('one unusable entry makes the typed file unusable, and a time without a zone is UTC', () => {
  for (const wrong of [{usd:0}, {usd:'200'}, {granted:'soon'}, {expires:iso(now - 20 * DAY)}, {key_files:'a.env'}, {service:''}, {id:'a b'}])
    expect(() => credits(typed({id:'good'}), typed(wrong)), JSON.stringify(wrong)).toThrow();
  expect(() => credits(typed(), typed())).toThrow();
  expect(credits(typed({granted:iso(now - DAY).slice(0, 19)}))[0]!.granted).toBe(iso(now - DAY));
  expect(credits(typed({account:undefined}))[0]!.account).toBeNull();
});

test('a key\'s end is said from 14 days before it on, and when nobody knows it', () => {
  const [credit] = credits(typed({key_files:['a.env', 'b.env']}));
  const ends = (a: string, b = 'none') => keyEnds(JSON.stringify({checked:iso(now).slice(0, 10), keys:[{file:'a.env', expires:a}, {file:'b.env', expires:b}, {file:'c.env', expires:iso(now)}]}), new Set(['a.env', 'b.env']));
  expect(ends('none')).toEqual([]);
  const one = {...credit!, files:['a.env']};
  expect(keyOf(one, ends(iso(now + 14 * DAY)), now)).toBeNull();
  expect(keyOf(one, ends(iso(now + 14 * DAY - 1)), now)).toEqual({file:'a.env', expires:iso(now + 14 * DAY - 1)});
  expect(keyOf(one, ends('unknown'), now)).toEqual({file:'a.env', expires:null});
});

test('of a credit with two keys the one that pays last is said: an ended one says nothing while the other can pay', () => {
  const [credit] = credits(typed({key_files:['a.env', 'b.env'], expires:iso(now + 10 * DAY)}));
  const end = (v: number|string) => typeof v === 'string' ? v : iso(now + v * DAY);
  const said = (a: number|string, b: number|string) => keyOf(credit!, keyEnds(JSON.stringify({keys:[{file:'a.env', expires:end(a)}, {file:'b.env', expires:end(b)}]}), new Set(credit!.files)), now);
  expect(said(-1, 'none')).toBeNull();
  expect(said(-1, 5)).toEqual({file:'b.env', expires:end(5)});
  expect(said(-1, 20)).toBeNull(); // the credit ends first
  expect(said(-1, -2)).toEqual({file:'a.env', expires:end(-1)}); // none can pay any more
  expect(said(-1, 'unknown')).toEqual({file:'b.env', expires:null});
  expect(said('unknown', 20)).toBeNull(); // the other one lasts as long as the credit
  // A key that does not work says nothing beside one that does, also when its own date is the later one.
  for (const later of [8, 20]) expect(keyOf(credit!, [{file:'a.env', expires:end(later), state:'ended'}, {file:'b.env', expires:end(5)}], now)).toEqual({file:'b.env', expires:end(5)});
});

function m4(files: object[] | string = [typed()]) {
  const root = scratch(), config = join(root, 'config'), dir = join(root, 'spend'), log: string[] = [];
  mkdirSync(config); mkdirSync(dir);
  const type = (value: object[] | string) => writeFileSync(join(config, 'api-credits.json'), typeof value === 'string' ? value : JSON.stringify({credits:value}));
  type(files);
  return {config, dir, log, type, block:(at = now) => creditsBlock(config, dir, at, m => log.push(m))};
}

test('the M4\'s block has names, dates and dollars: no address, and nothing at all without the typed file', async () => {
  const f = m4();
  write(f.dir, [line(now - 1000, 8)]);
  writeFileSync(join(f.dir, 'key-dates.json'), JSON.stringify({checked:iso(now).slice(0, 10), keys:[{file:'a.env', service:'OpenAI', account:'name@example.com', expires:iso(now + DAY), state:'expired'}]}));
  const block = (await f.block())!;
  expect(block).toEqual(blockOf(JSON.parse(JSON.stringify(block)))!);
  expect(block.ends).toEqual([{file:'a.env', expires:iso(now + DAY), state:'ended'}]);
  expect(split(block.credits, block)[0]!.left).toBe(192);
  expect(JSON.stringify(block)).not.toContain('@');
  expect(block.credits[0]!.account).toBe('example.com'); // as the pages shorten it
  expect(statSync(join(f.config, 'api-spend-cache.json')).mode & 0o777).toBe(0o600);
  rmSync(join(f.config, 'api-credits.json'));
  expect(await f.block()).toBeUndefined();
  expect(f.log).toEqual([]);
});

test('what cannot be read keeps the block of before with its old time', async () => {
  const f = m4();
  write(f.dir, [line(now - 1000, 8)]);
  const before = (await f.block(now - 60_000))!;
  writeFileSync(join(f.config, 'usage.json'), JSON.stringify({accounts:[], api:before}));
  f.type('{"credits":[');
  expect(await f.block()).toEqual(before);
  f.type([typed()]);
  writeFileSync(join(f.dir, 'key-dates.json'), 'x');
  expect((await f.block())!.observed_at).toBe(iso(now));
  chmodSync(f.dir, 0);
  try { expect(await f.block()).toEqual(before); } finally { chmodSync(f.dir, 0o700); }
  rmSync(join(f.config, 'usage.json'));
  f.type('{');
  expect(await f.block()).toBeNull();
  expect(f.log).toEqual(['The API credits cannot be read', 'The end dates of the API keys cannot be read', 'The API credits cannot be read', 'The API credits cannot be read']);
});

test('a count that cannot be read, with no block of before, is never told to the M1 as no credits', async () => {
  const f = m4('{'), sent: string[] = [];
  const snapshot = {schema_version:1, observed_at:iso(now), vendors:{}} as any;
  const file = join(f.config, 'vendors-m4.json');
  await queueVendorTransfer(f.config, snapshot, now, async bytes => { sent.push(bytes.trim()); }, await f.block());
  writeFileSync(file, sent[0]!);
  await expect(deliveredBlock(file)).rejects.toThrow('unusable block'); // the M1 keeps its last count and marks it old
  rmSync(join(f.config, 'api-credits.json'));
  await queueVendorTransfer(f.config, snapshot, now, async bytes => { sent.push(bytes.trim()); }, await f.block());
  writeFileSync(file, sent[1]!);
  expect(await deliveredBlock(file)).toBeNull();
});

test('the count goes to the M1 with the newest snapshot only, and never waits in the outbox', async () => {
  const dir = scratch(), sent: string[] = [], outbox = join(dir, 'vendor-outbox');
  const snapshot = {schema_version:1, observed_at:iso(now), vendors:{codex:{observed_at:iso(now), pct:5}}} as any;
  await expect(queueVendorTransfer(dir, snapshot, now, async () => { throw Error('offline'); }, {first:null})).rejects.toThrow('offline');
  expect(readdirSync(outbox).map(name => JSON.parse(readFileSync(join(outbox, name), 'utf8')))).toEqual([snapshot]);
  await queueVendorTransfer(dir, snapshot, now + 1, async bytes => { sent.push(...bytes.trim().split('\n')); }, {first:'x'});
  expect(sent.map(text => JSON.parse(text))).toEqual([{...snapshot, api:{first:'x'}}, snapshot]);
});

test('very many purposes make one line of the rest, for measured and unmeasured requests apart', async () => {
  const dir = scratch(), list = credits(typed());
  const many = (o: object) => Array.from({length:200}, (_, i) => line(now - 1000, 0.25, {purpose:'p' + i, ...o}));
  write(dir, [...many({}), ...many({unmeasured:true})]);
  const count = await spend(dir, list);
  expect(count.spent.length).toBeLessThanOrEqual(18);
  expect(count.spent.filter(s => s.purpose === 'Other').map(s => !!s.loose).sort()).toEqual([false, true]);
  expect(left(list, count).a).toBeCloseTo(100, 6);
});

test('of two keys with one credit in common, the key that has no other pays first: never more left than there is', async () => {
  const list = credits(typed({id:'shared', usd:10, key_files:['a.env', 'b.env'], expires:iso(now + DAY)}), typed({id:'own', usd:10}));
  for (const files of [['a.env', 'b.env'], ['b.env', 'a.env']]) {
    const dir = scratch();
    write(dir, files.map(key_file => line(now - 1000, 10, {key_file})));
    expect(left(list, await spend(dir, list))).toEqual({shared:0, own:0});
  }
});

test('a snapshot that would be too large for the M1 with the count goes without it, and one line says so', async () => {
  const snapshot = {schema_version:1, observed_at:iso(now), vendors:{}} as any, log: string[] = [], sent: string[] = [];
  const queue = (purpose: string) => queueVendorTransfer(scratch(), snapshot, now, async bytes => { sent.push(bytes.trim()); }, {purpose}, m => log.push(m));
  const room = 65_536 - Buffer.byteLength(JSON.stringify({...snapshot, api:{purpose:''}})) - 1; // the line's own end
  await queue('x'.repeat(room));
  expect(Buffer.byteLength(sent[0]! + '\n')).toBe(65_536);
  expect(log).toEqual([]);
  // Two bytes each: fewer characters than the limit, and more bytes.
  await queue('\u05d0'.repeat(room / 2 + 1));
  expect(JSON.parse(sent[1]!)).toEqual({...snapshot, api:null});
  expect(log).toEqual(['The API credits are too large to send']);
});

test('a file that never answers holds the writer up for a moment only, and leaves the block of before', async () => {
  const f = m4();
  const before = (await f.block(now - 60_000))!;
  writeFileSync(join(f.config, 'usage.json'), JSON.stringify({api:before}));
  const pipe = join(f.config, 'api-credits.json');
  rmSync(pipe);
  expect(Bun.spawnSync(['/usr/bin/mkfifo', pipe]).exitCode).toBe(0);
  try {
    const answer = await Promise.race([creditsBlock(f.config, f.dir, now, m => f.log.push(m), 50), Bun.sleep(2000).then(() => 'still waiting')]);
    expect(answer).toEqual(before);
    expect(f.log).toEqual(['The API credits cannot be read']);
  } finally { await Bun.spawn(['/bin/sh', '-c', 'echo > "$0"', pipe]).exited; }
});

test('the block of before has the same limit: when it never answers either, the count is null', async () => {
  const f = m4('{'), pipe = join(f.config, 'usage.json');
  expect(Bun.spawnSync(['/usr/bin/mkfifo', pipe]).exitCode).toBe(0);
  try {
    const answer = await Promise.race([creditsBlock(f.config, f.dir, now, m => f.log.push(m), 50), Bun.sleep(2000).then(() => 'still waiting')]);
    expect(answer).toBeNull();
    expect(f.log).toEqual(['The API credits cannot be read']);
  } finally { await Bun.spawn(['/bin/sh', '-c', 'echo > "$0"', pipe]).exited; }
});
