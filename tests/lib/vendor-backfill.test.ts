import { expect, test } from 'bun:test';
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseVendorLogs, dedupeVendorReadings, insertVendorBackfill } from '../../src/lib/vendor-backfill';

// Short numeric clauses from private triage logs; no titles, names, emails or keys.
const day = `${new Date().getUTCFullYear()}-01-16`;
const file = `${day}-TRIAGE-LOG.md`;
test('dry-run manifest refuses every alias of a triage log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vendor-')), log = join(dir, file);
  const run = (out:string) => Bun.spawnSync([process.execPath, 'scripts/backfill-vendor-history.ts',
    '--input', dir, '--manifest', out, '--dry-run', '--url', 'http://localhost:1'], {env:{HOME:dir}});
  try {
    writeFileSync(log, 'only copy');
    linkSync(log, join(dir,'hard'));
    symlinkSync(log, join(dir,'soft'));
    for (const out of [log, dir+'/./'+file, join(dir,'hard'), join(dir,'soft')]) {
      const job = run(out);
      expect(readFileSync(log,'utf8')).toBe('only copy');
      expect(job.stderr.toString()).toContain('manifest conflicts with input');
      expect(job.exitCode).toBe(1);
    }
    const old = join(dir,'manifest');
    writeFileSync(old,'old');
    expect(run(old).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(old,'utf8')).summary.mode).toBe('dry-run');
  } finally { rmSync(dir,{recursive:true}); }
});
const parse = (body:string) => parseVendorLogs([{file,text:body}]);
const line = (s:string) => `00:17 IST RUN: ${s}`;

test('real usage clauses, direction rules and vendor windows', () => {
  const p = parse(line('Codex 29; Gemini 0 (agy)')+'\n'+line('codex 94% used (7d), cursor 100%')+'\n'+
    line('codex 97% (orc acted 09:44, no wake), cursor 100%, antigravity 100%')+'\n'+line('Cursor 49.4%'));
  expect(p.accepted.map(r=>[r.vendor,r.pct])).toEqual([
    ['codex',29],['antigravity',100],['codex',94],['cursor',100],['codex',97],['cursor',100],['antigravity',100],['cursor',49.4]]);
  expect(p.accepted[0]).toMatchObject({window:'7d',source:`${file}:1`,rule:'cache-usedPercent'});
  expect(p.accepted[1]!.rule).toBe('agy-remaining');
  expect(p.accepted[2]!.rule).toBe('explicit-used');
});

test('explicit used/left wins; unsupported, stale, malformed and ambiguous clauses are skipped with sources', () => {
  const p = parse([
    'Codex 20% left; Cursor remaining 70%; Gemini 4% used (agy)',
    'Codex confinement decision), disk (M1 fall 39',
    'Gemini 30%; Codex 101%; Cursor 12 requests',
    'Codex 41% (stale); Cursor 38.9% (stale)',
    'Gemini weekly remaining 010:31 IST',
  ].map(line).join('\n'));
  expect(p.accepted.map(r=>r.pct)).toEqual([80,30,4]);
  expect(p.skipped.map(r=>r.reason)).toEqual(expect.arrayContaining(['not-a-reading','ambiguous-direction','out-of-range','not-a-percentage','stale-reading','malformed-number']));
  expect(p.skipped.every(r=>r.source.startsWith(file+':'))).toBe(true);
});

test('Israel midnight crosses UTC date; malformed and absent leading clocks never inherit another run clock', () => {
  const p = parse(line('Codex 29')+'\n11:03:18:36 IST Codex 12%\nNUMBERS 22:04: Cursor 42.5%');
  const prev = new Date(`${day}T00:00:00Z`).getTime()-2*3600000+17*60000;
  expect(p.accepted[0]!.observed_at).toBe(new Date(prev).toISOString());
  expect(p.skipped.map(r=>r.reason)).toEqual(['invalid-timestamp','invalid-timestamp']);
});

test('dedupe uses vendor + five-minute bucket; conflicting readings never silently pick a value', () => {
  const rows = parse('10:01 IST Codex 20%; Cursor 30%\n10:03 IST Codex 21%\n10:06 IST Codex 22%').accepted;
  const existing = [{vendor:'codex',observed_at:rows[0]!.observed_at}];
  const p = dedupeVendorReadings(rows,existing);
  expect(p.accepted.map(r=>[r.vendor,r.pct])).toEqual([['cursor',30],['codex',22]]);
  expect(p.skipped).toHaveLength(2);
  expect(dedupeVendorReadings(rows,[]).skipped.map(r=>r.reason)).toContain('duplicate-bucket');
  expect(parse(line('Codex 20%, Codex 40%')).accepted).toHaveLength(0);
});

test('apply checks provenance schema, uses stable tokens, and a fresh replay inserts zero', async () => {
  const rows = parse(line('Codex 20%')).accepted;
  const stored: typeof rows = [];
  const tokens:string[] = [];
  const ch = {queryJSON:async <T>(sql:string) => (sql.includes('system.columns') ? [{name:'source'}] : stored) as T[],
    insert:async (_:string,batch:readonly unknown[],token?:string) => {stored.push(...batch as typeof rows);tokens.push(token!);}};
  expect(await insertVendorBackfill(ch,rows)).toBe(1);
  expect(await insertVendorBackfill(ch,rows)).toBe(0);
  expect(tokens[0]).toMatch(/^[a-f0-9]{64}$/);
  expect(stored[0]!.source).toStartWith('triage-v1:');
});

test('apply batches a full day, keeps payload-stable retry tokens and refuses before schema 014', async () => {
  const rows=parse(Array.from({length:220},(_,i)=>`${String(Math.floor(i/12)).padStart(2,'0')}:${String(i%12*5).padStart(2,'0')} IST Codex 20%; Cursor 30%`).join('\n')).accepted;
  const batches:unknown[][]=[],tokens:string[]=[];
  const ch={queryJSON:async <T>(sql:string)=>(sql.includes('system.columns')?[{name:'source'}]:[]) as T[],
    insert:async (_:string,batch:readonly unknown[],token?:string)=>{batches.push([...batch]);tokens.push(token!);}};
  expect(await insertVendorBackfill(ch,rows)).toBe(440);
  expect(batches.length).toBeLessThanOrEqual(2); // Israel midnight crosses two UTC days
  const first=[...tokens];
  await insertVendorBackfill(ch,rows);
  expect(tokens.slice(first.length)).toEqual(first);
  await insertVendorBackfill(ch,rows.slice(1));
  expect(tokens.at(-1)).toBe(first.at(-1)); // unaffected day has identical payload
  expect(tokens.at(-2)).not.toBe(first[0]); // changed batch must never reuse a token
  const before=batches.length;
  await expect(insertVendorBackfill({...ch,queryJSON:async()=>[]},rows)).rejects.toThrow('schema 014');
  expect(batches).toHaveLength(before);
});
