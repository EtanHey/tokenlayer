import { readdir, readFile, writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { ClickHouse } from '../src/lib/clickhouse';
import { startLocalClickHouse } from '../src/lib/local-clickhouse';
import { parseVendorLogs, planVendorBackfill, insertVendorBackfill } from '../src/lib/vendor-backfill';

// No ambient ClickHouse config: a caller must explicitly select throwaway local or a lead-owned endpoint.
const args = process.argv.slice(2);
const value = (key:string) => args[args.indexOf(key)+1];
for (let i=0;i<args.length;i++) {
  if (['--input','--manifest','--url'].includes(args[i]!)) {if (!args[++i] || args[i]!.startsWith('--')) throw Error('Missing option value');}
  else if (!['--local','--dry-run','--apply'].includes(args[i]!)) throw Error('Unknown option');
}
if (!args.includes('--input') || !args.includes('--manifest') || args.includes('--apply') && args.includes('--dry-run')
  || args.includes('--local') === args.includes('--url'))
  throw Error('Usage: bun scripts/backfill-vendor-history.ts --input DIR --manifest FILE (--local | --url URL) [--dry-run | --apply]');
const apply = args.includes('--apply');
const dir = value('--input')!, manifest = value('--manifest')!;
const names = (await readdir(dir)).filter(f=>/^\d{4}-\d{2}-\d{2}-TRIAGE-LOG\.md$/.test(f)).sort();
const output = statSync(manifest, {bigint:true, throwIfNoEntry:false});
if (output) for (const name of names) {
  const input = statSync(join(dir,name), {bigint:true});
  if (input.dev === output.dev && input.ino === output.ino) throw Error('manifest conflicts with input');
}
let local:Awaited<ReturnType<typeof startLocalClickHouse>>|undefined;
try {
  let ch:ClickHouse;
  if (args.includes('--local')) {
    local = await startLocalClickHouse(); ch=local.client;
    await ch.exec('CREATE DATABASE tokenlayer');
    for (const f of ['013_vendor_usage.sql','014_vendor_history_source.sql'])
      await ch.exec((await readFile(join(import.meta.dir,'../schema',f),'utf8')).split('\n').filter(l=>!l.startsWith('--')).join('\n').replace(/;\s*$/,''));
  } else {
    const url = new URL(value('--url')!);
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password) throw Error('Invalid endpoint');
    ch=new ClickHouse({url:url.toString(),database:'tokenlayer',user:process.env.CLICKHOUSE_USER || 'default',password:process.env.CLICKHOUSE_PASSWORD || ''});
  }
  const files = await Promise.all(names.map(async file=>({file,text:await readFile(join(dir,file),'utf8')})));
  if (!files.length) throw Error('No triage files');
  const parsed = parseVendorLogs(files), now=Date.now();
  const retained = parsed.accepted.filter(r=>{
    const t=Date.parse(r.observed_at);
    if (t<=now && t>now-30*86400000) return true;
    parsed.skipped.push({vendor:r.vendor,source:r.source,reason:t>now?'future-reading':'outside-retention'}); return false;
  });
  const plan = await planVendorBackfill(ch,retained);
  const skipped=[...parsed.skipped,...plan.skipped];
  const byVendorDay:Record<string,number>={}, skippedByReason:Record<string,number>={};
  for (const r of plan.accepted) {const key=`${r.vendor}/${r.observed_at.slice(0,10)}`;byVendorDay[key]=(byVendorDay[key]||0)+1;}
  for (const r of skipped) skippedByReason[r.reason]=(skippedByReason[r.reason]||0)+1;
  const dates=plan.accepted.map(r=>r.observed_at).sort();
  const summary={mode:apply?'apply':'dry-run',files:files.length,parsed:parsed.accepted.length,planned:plan.accepted.length,
    first:dates[0]??null,last:dates.at(-1)??null,byVendorDay,skippedByReason};
  // Write the audit before apply; all accepted candidates remain available even when deduped or expired.
  await writeFile(manifest,JSON.stringify({summary,accepted:parsed.accepted,planned:plan.accepted,skipped},null,2),{mode:0o600});
  console.log(JSON.stringify({...summary,inserted:apply ? await insertVendorBackfill(ch,plan.accepted) : 0},null,2));
} finally {await local?.stop();}
