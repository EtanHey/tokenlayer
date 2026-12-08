import { createHash } from 'node:crypto';
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
const ctx:any=createContext({Intl,Date,Math,Number,String,Object,Array,Set,Map,JSON,isFinite});
runInContext(readFileSync('src/dashboard/overview.js','utf8'),ctx);
const {dispatchPool}=ctx.TL, H=3600000, D=24*H, from=Math.floor(Date.now()/H)*H;
let seed=0x5eed5;
const rand=(n:number)=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)%n;};
test('600 seeded dispatch scenarios conserve demand, follow rank and only refill at their own resets',()=>{
 for(let c=0;c<600;c++) {
  const accounts=Array.from({length:1+rand(5)},(_,i)=>({id:String(i),used:rand(101),enabled:rand(4)!==0,
   cool:rand(3)===0?from+rand(24)*H:null,reset:from+(1+rand(200))*H}));
  const demand=rand(31), until=from+(1+rand(360))*H;
  const out=dispatchPool(accounts,demand,from,until);
  for(let j=1;j<out.points.length;j++) {
   const t0=out.points[j-1].t,t1=out.points[j].t,dt=(t1-t0)/H;
   const before=accounts.map(a=>out.routes[a.id].pts[j-1].v);
   const after=accounts.map(a=>out.routes[a.id].pts[j].v);
   const delta=after.map((v:number,i:number)=>v-before[i]);
   expect(after.every((v:number)=>v>=0&&v<=100)).toBe(true);
   if(dt>0) {
    const first=accounts.findIndex((a,i)=>a.enabled&&before[i]<100&&!(a.cool!>t0));
    const changed=delta.flatMap((v:number,i:number)=>v>1e-8?[i]:[]);
    expect(changed.length).toBeLessThanOrEqual(1);
    if(changed.length) expect(changed[0]).toBe(first);
    expect(delta.reduce((n:number,v:number)=>n+v,0)).toBeCloseTo(first<0?0:demand*dt,6);
    expect(delta.every((v:number)=>v>=-1e-8)).toBe(true);
   } else {
    for(let i=0;i<accounts.length;i++) {
     const reset=t1>=accounts[i]!.reset && (t1-accounts[i]!.reset)%(7*D)===0;
     expect(after[i]).toBe(reset?0:before[i]);
     if(reset) expect(out.routes[accounts[i]!.id].resets.find((r:any)=>r.t===t1).gain).toBe(before[i]);
    }
   }
   for(let i=0;i<accounts.length;i++) if(!accounts[i]!.enabled) expect(delta[i]).toBeLessThanOrEqual(0);
  }
  expect(dispatchPool(accounts,null,from,until)).toBeNull();
 }
});

test('192 cold-session samples bind forecast choice to HubRouting Candidates/Pick',()=>{
 const model=readFileSync('formal/hub-routing/HubRouting.tla','utf8');
 // Fail closed if the model projection changes. TLC checks these same rows separately.
 expect(model).toContain('Candidates == {a \\in A: ~s.disabled[a] /\\ s.kind \\notin s.excluded[a] /\\\n                        ~s.cool[a][s.kind] /\\ a \\notin s.tried}');
 expect(model).toContain('s.priority[a]>s.priority[b] \\/\n                       (s.priority[a]=s.priority[b] /\\ a<=b)');
 const corpus=readFileSync('formal/forecast-routing/generated/samples.json','utf8');
 expect(readFileSync('formal/forecast-routing/generated/ForecastBinding.tla','utf8')).toContain('samples.json SHA256 '+createHash('sha256').update(corpus).digest('hex'));
 const rows=JSON.parse(corpus);
 expect(rows.length).toBe(192);
 for(const row of rows) {
  const ordered=row.accounts.slice().sort((a:any,b:any)=>b.priority-a.priority||a.id-b.id);
  const out=dispatchPool(ordered.map((a:any)=>({id:String(a.id),used:0,reset:from+24*H,
   enabled:!a.disabled&&!a.excluded,cool:a.cool?from+H:null})),1,from,from+H/2);
  const served=ordered.filter((a:any)=>out.routes[a.id].pts.at(-1).v>0);
  expect(served.map((a:any)=>a.id)).toEqual(row.pick?[row.pick]:[]);
 }
});
