import {expect,test} from 'bun:test';
import {HOUR,MIN,seasonalPath} from '../../src/forecast/seasonal';
import {roughPath} from '../../src/forecast/rough';
import {meter} from './fixtures';
const now=Math.floor(Date.now()/HOUR)*HOUR+20*MIN, at=now-2*HOUR, reset=at+168*HOUR;
const rows=meter({from:now-29*24*HOUR,to:at-30*MIN,firstReset:at,everyMin:10,rate:()=>.4}).map(r=>({...r,available:r.at}));
const o={claude:true,freshMinutes:10,horizonHours:240,inferred:{at,reset}};
test('usual week retains its measured historical rates but starts full at the inferred reset',()=>{
 const f=seasonalPath(rows,now,o);
 expect(f.points).not.toBeNull();
 if(!f.points) throw Error(f.reason);
 expect(f).toMatchObject({inferred_from:at});
 expect(f.points[0]).toEqual({t:at,v:0});
 expect(f.points.find(p=>p.t===now)).toEqual({t:now,v:0});
 expect(f.points.at(-1)!.t).toBeLessThanOrEqual(reset);
 expect(f.points.some(p=>p.t>now && p.v>0)).toBe(true);
});
test('rough estimate uses the previous measured pace from full, without counting inferred samples',()=>{
 const f=roughPath(rows,now,o);
 expect(f.points).not.toBeNull();
 if(!f.points) throw Error(f.reason);
 expect(f).toMatchObject({anchor:'inferred',inferred_from:at});
 expect(f.points[0]).toEqual({t:at,v:0});
 expect(f.points[1]).toEqual({t:now,v:0});
 expect(f.rate_per_hour).toBeCloseTo(.4,2);
 expect(f.points.at(-1)!.t).toBeLessThanOrEqual(reset);
});
test('rough estimate refuses a pace older than the cycle before the inferred reset',()=>{
 const old=rows.map(r=>({...r,at:r.at-8*7*24*3600000,available:r.available-8*7*24*3600000}));
 const f=roughPath(old,now,o);
 expect(f.points).toBeNull();
 expect(f).toMatchObject({cause:'stale'});
});
