import { overviewSource } from "../../src/dashboard/overview-source";
import { selectorRanks } from '../../src/dashboard/server';
import { createHash } from 'node:crypto';
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
const ctx:any=createContext({Intl,Date,Math,Number,String,Object,Array,Set,Map,JSON,isFinite});
const source=overviewSource(readFileSync('src/dashboard/overview.js','utf8'));
runInContext(source,ctx);
const {dispatchPool,poolModel,accountModel}=ctx.TL, H=3600000, D=24*H, from=Math.floor(Date.now()/H)*H;
let seed=0x5eed5;
const rand=(n:number)=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)%n;};
function requireResets(out:any,accounts:any[],until:number) {
 for(const a of accounts) for(let reset=a.reset;reset<until;reset+=7*D) {
  const points=out.routes[a.id].pts.filter((p:any)=>p.t===reset);
  expect(points.length).toBeGreaterThanOrEqual(2);
  expect(points.at(-1).v).toBe(0);
  expect(out.routes[a.id].resets.some((r:any)=>r.t===reset)).toBe(true);
 }
}
function requireEmptyAt(out:any,accounts:any[]) {
 const firstEmpty=out.points.find((p:any,j:number)=>accounts.every(a=>!a.enabled||out.routes[a.id].pts[j].v>=100));
 expect(out.emptyAt).toBe(firstEmpty?.t??null);
}
function mutatedDispatch(replace:(text:string)=>string) {
 const mutated=replace(source);
 expect(mutated !== source).toBe(true);
 const isolated:any=createContext({Intl,Date,Math,Number,String,Object,Array,Set,Map,JSON,isFinite});
 runInContext(mutated,isolated);
 return isolated.TL.dispatchPool;
}
test('required-reset assertion kills removal of the entire refill block',()=>{
 const accounts=[{id:'account-a',used:70,enabled:true,cool:null,reset:from+H}];
 const until=from+2*H;
 requireResets(dispatchPool(accounts,1,from,until),accounts,until);
 const mutant=mutatedDispatch(s=>s.replace(/if \(t === refill\) \{[\s\S]*?\n\s*push\(\);\n\s*\}/,''));
 expect(()=>requireResets(mutant(accounts,1,from,until),accounts,until)).toThrow();
});
test('first-exhaustion assertion kills isEmpty always false',()=>{
 const accounts=[{id:'account-a',used:98,enabled:true,cool:null,reset:from+24*H}];
 const until=from+4*H;
 requireEmptyAt(dispatchPool(accounts,1,from,until),accounts);
 const mutant=mutatedDispatch(s=>s.replace(/const isEmpty = \(\) => [^;]+;/,'const isEmpty = () => false;'));
 expect(()=>requireEmptyAt(mutant(accounts,1,from,until),accounts)).toThrow();
});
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
  // Require each expected reset, rather than only validating reset events the implementation emits.
  requireResets(out,accounts,until);
  requireEmptyAt(out,accounts);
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
  const ranks=selectorRanks(row.accounts.map((a:any)=>({...a,id:String(a.id)})));
  const models=row.accounts.slice().reverse().map((a:any)=>{
   const acct={credential:String(a.id),label:'Account '+a.id,route_rank:ranks.get(String(a.id)),
    blocked:a.disabled||a.excluded?'disabled':null,cooldown_until:a.cool?new Date(from+H).toISOString():null,
    weekly:{state:'fresh',pct:0,observed_at:new Date(from).toISOString(),reset_at:new Date(from+24*H).toISOString()}};
   return accountModel(acct,{weekly:{per_hour:0.5,pace_24h:{per_hour:0.5}}},[],from+H/2);
  });
  const out=poolModel(models,from,from+H/2,{mode:'off',applied:'OFF'});
  const served=row.accounts.filter((a:any)=>out.routes[a.id].pts.at(-1).v>0);
  expect(served.map((a:any)=>a.id)).toEqual(row.pick?[row.pick]:[]);
 }
});
