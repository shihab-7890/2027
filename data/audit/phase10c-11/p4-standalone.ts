// @ts-nocheck
/** Frozen P4 shadow and standalone replay. Run: npx tsx data/audit/phase10c-11/p4-standalone.ts */
import fs from "node:fs"; import path from "node:path";
import { MtfRingAggregator } from "./research-core/ring-buffer";
import { TF_MS } from "./research-core/types";
import { getLatestAtr } from "./research-core/indicators";
import { findCausalConfirmedPivots } from "./research-core/market-context";
import { evaluateActiveBarPhysics, checkForcedFlatExit } from "./research-core/sim-helpers";
import { isXauMarketClosedUtc } from "./research-core/regime-gate";
import { resolveScalpProfile } from "./research-core/production-profiles";
const dir=path.resolve("data/audit/phase10c-11"), file=path.resolve("data/audit/eight-month-diagnosis/02_RAW_1M_CANDLES.csv");
const spans=[["2024-12-08","2025-01-01","2025-02-28T23:59:59.999Z"],["2025-12-08","2026-01-01","2026-04-30T23:59:59.999Z"],["2026-07-08","2026-08-01","2026-08-31T23:59:59.999Z"],["2026-11-07","2026-12-01","2026-12-29T23:59:59.999Z"]];
const d=(t:number)=>new Date(t).toISOString().slice(0,10), m=(t:number)=>d(t).slice(0,7), r=(x:number,n=4)=>Math.round(x*10**n)/10**n;
function csv(name:string,rows:any[],heads?:string[]){const h=heads??(rows.length?Object.keys(rows[0]):[]);const q=(x:any)=>{const s=x==null?"":String(x);return /[,"\n]/.test(s)?`"${s.replaceAll('"','""')}"`:s;};fs.writeFileSync(path.join(dir,name),[h.join(","),...rows.map(z=>h.map(k=>q(z[k])).join(","))].join("\n")+"\n");}
function median(a:number[]){const s=[...a].sort((x,y)=>x-y);return s[Math.floor(s.length/2)]??0;}
function lower(a:any[],t:number){let lo=0,hi=a.length;while(lo<hi){const mid=(lo+hi)>>1;if(a[mid].time<t)lo=mid+1;else hi=mid;}return lo;}
const raw=new Map<number,any>();for(const ln of fs.readFileSync(file,"utf8").split(/\r?\n/).slice(1)){if(!ln)continue;const c=ln.split(","),t=+c[0];if(t>=Date.parse("2026-12-30"))continue;raw.set(t,{time:t,open:+c[2],high:+c[3],low:+c[4],close:+c[5],volume:+c[6],completeness:1});}
const all=[...raw.values()].sort((a,b)=>a.time-b.time);
const override={...resolveScalpProfile("XAUUSD","V4_5_COMPOUNDER").overrides};delete override.costPreset;delete override.signalGateReferenceCostPreset;
const candidates:any[]=[],ledger:any[]=[],rejects:Record<string,number>={};
for(let si=0;si<spans.length;si++){
  const [warm,start,end]=spans[si],ws=Date.parse(warm),ss=Date.parse(start),ee=Date.parse(end),bars=all.filter(b=>b.time>=ws&&b.time<=ee);
  const agg=new MtfRingAggregator(1000000), tf:any={"5m":[],"15m":[],"1h":[]};
  for(const b of bars){if(isXauMarketClosedUtc(b.time,b))continue;const {closed}=agg.ingest1m(b);for(const k of ["5m","15m","1h"])if(closed[k])tf[k].push({...closed[k],ready:Math.max(closed[k].time+TF_MS[k],b.time+60000)});}
  const m5=tf["5m"],m15=tf["15m"],h1=tf["1h"];
  let lastZoneStart=-Infinity;
  const segCandidates:any[]=[];
  for(let i=25;i<m15.length;i++){
    const six=m15.slice(i-5,i+1),prior=m15.slice(i-25,i-5),zt=m15[i].ready;
    if(zt<ss||zt>ee||zt-lastZoneStart<90*60000)continue;
    const med=median(prior.map(b=>b.high-b.low)),zmed=median(six.map(b=>b.high-b.low));
    const zh=Math.max(...six.map(b=>b.high)),zl=Math.min(...six.map(b=>b.low));
    let overlaps=0;for(let j=1;j<six.length;j++){const a=six[j-1],b=six[j],ol=Math.max(0,Math.min(a.high,b.high)-Math.max(a.low,b.low));if(ol>=0.5*Math.min(a.high-a.low,b.high-b.low))overlaps++;}
    if(!(med>0&&zmed<=0.7*med&&zh-zl<=2*med&&overlaps>=4))continue;
    lastZoneStart=zt;
    const first=m5.findIndex(b=>b.ready>zt);if(first<0)continue;
    let bo=-1,dirx="";
    for(let j=first;j<m5.length&&m5[j].ready<=zt+30*60000;j++){
      const b=m5[j],atr=getLatestAtr(m5.slice(Math.max(0,j-20),j),14);if(!atr)continue;
      const width=b.high-b.low,body=width>0?Math.abs(b.close-b.open)/width:0,loc=width>0?(b.close-b.low)/width:0.5;
      if(body<0.6)continue;
      if(b.close>zh+0.1*atr&&b.close>b.open&&loc>=0.75){bo=j;dirx="LONG";break;}
      if(b.close<zl-0.1*atr&&b.close<b.open&&loc<=0.25){bo=j;dirx="SHORT";break;}
    }
    if(bo<0||bo+1>=m5.length)continue;
    const conf=m5[bo+1],bc=m5[bo],t=conf.ready;if(t>zt+30*60000){rejects.EXPIRED=(rejects.EXPIRED??0)+1;continue;}
    if(dirx==="LONG"?conf.close<=zh:conf.close>=zl){rejects.NO_ACCEPTANCE=(rejects.NO_ACCEPTANCE??0)+1;continue;}
    const dow=new Date(t).getUTCDay(),minute=new Date(t).getUTCHours()*60+new Date(t).getUTCMinutes();if(dow===0||dow===6||minute<390||minute>=1050){rejects.SESSION=(rejects.SESSION??0)+1;continue;}
    const atr=getLatestAtr(m5.slice(Math.max(0,bo-20),bo),14)!;const entry=conf.close,stop=dirx==="LONG"?zl-0.1*atr:zh+0.1*atr,risk=Math.abs(entry-stop),target=dirx==="LONG"?entry+1.25*risk:entry-1.25*risk;
    if(!(risk>0&&risk<=2.4*atr)){rejects.STOP_WIDTH=(rejects.STOP_WIDTH??0)+1;continue;}
    const availableH1=h1.filter(b=>b.ready<=t).slice(-80),piv=findCausalConfirmedPivots(availableH1,"1h",2,2).filter(p=>p.confirmedAt<=t);
    const opp=piv.filter(p=>dirx==="LONG"?p.type==="HIGH"&&p.price>entry:p.type==="LOW"&&p.price<entry).map(p=>p.price);
    if(opp.length){const near=dirx==="LONG"?Math.min(...opp):Math.max(...opp);if(dirx==="LONG"?near<target:near>target){rejects.OPPOSING_STRUCTURE=(rejects.OPPOSING_STRUCTURE??0)+1;continue;}}
    const id=`P4_${dirx}_${zt}_${t}`;segCandidates.push({id,segment:si,zoneFrozenAt:zt,breakoutCloseAt:bc.ready,decision:t,direction:dirx,zoneHigh:r(zh,5),zoneLow:r(zl,5),intendedEntry:r(entry,5),stopLoss:r(stop,5),takeProfit:r(target,5),atr:r(atr,5),playbookId:"P4_COMPRESSION_ACCEPTED_EXPANSION"});
  }
  candidates.push(...segCandidates);
  let stateDay="",dayCount=0,dayNet=0,lossStreak=0,lastExit=-Infinity,lastOutcome="",occupiedUntil=-Infinity;
  for(const c of segCandidates.sort((a,b)=>a.decision-b.decision)){
    const cd=d(c.decision);if(cd!==stateDay){stateDay=cd;dayCount=0;dayNet=0;lossStreak=0;}
    if(c.decision<occupiedUntil){rejects.OCCUPIED=(rejects.OCCUPIED??0)+1;continue;}
    if(dayCount>=4||dayNet<=-2||dayNet>=4||lossStreak>=2){rejects.DAILY_GUARD=(rejects.DAILY_GUARD??0)+1;continue;}
    if(c.decision-lastExit<(lastOutcome==="LOSS"?45:15)*60000){rejects.COOLDOWN=(rejects.COOLDOWN??0)+1;continue;}
    const idx=lower(bars,c.decision);if(idx>=bars.length||bars[idx].time>c.decision+5*60000||isXauMarketClosedUtc(bars[idx].time,bars[idx])||checkForcedFlatExit("XAUUSD",bars[idx].time,override)){rejects.NO_FILL=(rejects.NO_FILL??0)+1;continue;}
    const fill=bars[idx],gap=c.direction==="LONG"?fill.open-c.intendedEntry:c.intendedEntry-fill.open,risk=c.direction==="LONG"?fill.open-c.stopLoss:c.stopLoss-fill.open,rew=c.direction==="LONG"?c.takeProfit-fill.open:fill.open-c.takeProfit;
    if(gap>0.35*c.atr||risk<=0||rew/risk<1.15||fill.open<=Math.min(c.stopLoss,c.takeProfit)||fill.open>=Math.max(c.stopLoss,c.takeProfit)){rejects.FILL_GEOMETRY=(rejects.FILL_GEOMETRY??0)+1;continue;}
    const dossier:any={id:c.id,instrument:"XAUUSD",mode:"SCALP",direction:c.direction,entryType:"MARKET",triggerTimeframe:"5m",triggerCandleTime:c.decision-300000,intendedEntry:c.intendedEntry,stopLoss:c.stopLoss,takeProfit:c.takeProfit};
    const pos:any={dossier,fillTime:fill.time,entryPrice:fill.open,stopLoss:c.stopLoss,takeProfit:c.takeProfit,remainingCostPerUnit:0,plannedRiskPerUnit:risk,mfeR:0,maeR:0,barsHeld:0,lastSeenBarTime:fill.time};
    let outcome:any=null,exit:any=null;
    for(let j=idx;j<bars.length;j++){const b=bars[j];if(b.time>ee)break;if(isXauMarketClosedUtc(b.time,b))continue;const step=evaluateActiveBarPhysics({instrument:"XAUUSD",pos,bar:b,justFilledLimitOnThisBar:false,tickSize:0.01,strategyOverrides:override});if(step.closed){outcome=step;exit=b;break;}}
    if(!outcome||!exit){rejects.CENSORED=(rejects.CENSORED??0)+1;continue;}
    const netR=r(outcome.netR,4);ledger.push({...c,fillTimeIso:new Date(fill.time).toISOString(),fillPrice:r(fill.open,5),exitTimeIso:new Date(exit.time).toISOString(),exitReason:outcome.exitReason,netR,day:d(fill.time),month:m(fill.time),outcome:netR>0?"WIN":netR<0?"LOSS":"BE"});
    occupiedUntil=exit.time+60000;lastExit=exit.time;lastOutcome=netR<0?"LOSS":"WIN";dayCount++;dayNet+=netR;lossStreak=netR<0?lossStreak+1:0;
  }
  console.log(`P4 segment ${si}: candidates=${segCandidates.length}, fills=${ledger.filter(x=>x.segment===si).length}`);
}
const base=JSON.parse(fs.readFileSync(path.join(dir,"checkpoint-E00.json"),"utf8")).trades;
for(const c of candidates)c.duplicateExistingSignal=base.some((b:any)=>b.direction===c.direction&&Math.abs(Date.parse(b.decisionTimeIso)-c.decision)<=15*60000);
const overlap=candidates.filter(c=>c.duplicateExistingSignal).length;
const sum={candidates:candidates.length,overlapExistingSignals:overlap,uniqueNewOpportunities:candidates.length-overlap,executed:ledger.length,wins:ledger.filter(t=>t.netR>0).length,losses:ledger.filter(t=>t.netR<0).length,netR:r(ledger.reduce((a,t)=>a+t.netR,0),2),wrPct:ledger.length?r(ledger.filter(t=>t.netR>0).length/ledger.length*100,2):0,avgPerDay:r(ledger.length/170,2),rejects};
csv("08_P4_COMPLETE_TRADE_LEDGER.csv",ledger.map(t=>({...t,zoneFrozenAt:new Date(t.zoneFrozenAt).toISOString(),breakoutCloseAt:new Date(t.breakoutCloseAt).toISOString(),decisionTimeIso:new Date(t.decision).toISOString()})),["id","segment","zoneFrozenAt","breakoutCloseAt","decisionTimeIso","direction","zoneHigh","zoneLow","intendedEntry","stopLoss","takeProfit","atr","playbookId","fillTimeIso","fillPrice","exitTimeIso","exitReason","netR","day","month","outcome"]);
csv("p4-candidates.csv",candidates.map(c=>({...c,zoneFrozenAt:new Date(c.zoneFrozenAt).toISOString(),breakoutCloseAt:new Date(c.breakoutCloseAt).toISOString(),decisionTimeIso:new Date(c.decision).toISOString()})),["id","segment","zoneFrozenAt","breakoutCloseAt","decisionTimeIso","direction","zoneHigh","zoneLow","intendedEntry","stopLoss","takeProfit","atr","playbookId","duplicateExistingSignal"]);
fs.writeFileSync(path.join(dir,"p4-summary.json"),JSON.stringify(sum,null,2));console.log(sum);
