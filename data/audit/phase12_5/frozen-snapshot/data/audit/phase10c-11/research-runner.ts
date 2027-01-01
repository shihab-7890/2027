// @ts-nocheck
/** Isolated chronological replay for Phase 10C admission arms. Run: npx tsx data/audit/phase10c-11/research-runner.ts */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { analyzeMergedCandlesStartToEnd } from "./research-core/range-analyzer";
import { resolveScalpProfile } from "./research-core/production-profiles";
import { isXauMarketClosedUtc } from "./research-core/regime-gate";
import { TF_MS } from "./research-core/types";
import { MtfRingAggregator } from "./research-core/ring-buffer";

const dir = path.resolve("data/audit/phase10c-11");
const rawPath = path.resolve("data/audit/eight-month-diagnosis/02_RAW_1M_CANDLES.csv");
const cutoff = Date.parse("2026-12-30T00:00:00Z");
const segments = [
  ["SEG_2025_JAN_FEB", "2024-12-08", "2025-01-01", "2025-02-28T23:59:59.999Z"],
  ["SEG_2026_JAN_APR", "2025-12-08", "2026-01-01", "2026-04-30T23:59:59.999Z"],
  ["SEG_2026_AUG", "2026-07-08", "2026-08-01", "2026-08-31T23:59:59.999Z"],
  ["SEG_2026_DEC", "2026-11-07", "2026-12-01", "2026-12-29T23:59:59.999Z"],
] as const;
const zeroCost = { spread: 0, commissionPerUnit: 0, slippagePerSide: 0, feePctPerSide: 0, makerFeePctPerSide: 0, slippagePctPerSide: 0, tickSize: 0.01, minStep: 0.01 };
const months = new Set(["2025-01", "2025-02", "2026-01", "2026-02", "2026-03", "2026-04", "2026-08", "2026-12"]);
const specs = [
  { id: "E00", admission: "baseline" },
  { id: "E01", admission: "all" },
  { id: "E02", admission: "p3long" },
  { id: "E03", admission: "other" },
  { id: "E04", admission: "regime" },
  { id: "E05", admission: "entry" },
  { id: "E06", admission: "p4_standalone" },
  { id: "E07", admission: "baseline" },
  { id: "E08", admission: "p3long" },
  { id: "E09", admission: "regime_entry" },
  { id: "E10", admission: "regime_entry" },
  { id: "E11", admission: "selective_regime_entry" },
] as const;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const month = (ms: number) => day(ms).slice(0, 7);
const round = (v: number, d = 4) => Math.round(v * 10 ** d) / 10 ** d;
function csv(file: string, rows: Record<string, unknown>[], cols?: string[]) {
  const h = cols ?? (rows.length ? Object.keys(rows[0]) : []);
  const q = (v: unknown) => { const s = v == null ? "" : String(v); return /[,"\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };
  fs.writeFileSync(path.join(dir, file), [h.join(","), ...rows.map(r => h.map(k => q(r[k])).join(","))].join("\n") + "\n");
}
function loadRaw() {
  const data = fs.readFileSync(rawPath);
  const sha = crypto.createHash("sha256").update(data).digest("hex");
  const map = new Map<number, any>();
  for (const line of data.toString().split(/\r?\n/).slice(1)) {
    if (!line) continue;
    const c = line.split(","); const t = +c[0];
    if (!Number.isFinite(t) || t >= cutoff) continue;
    map.set(t, { time: t, open: +c[2], high: +c[3], low: +c[4], close: +c[5], volume: +c[6], completeness: 1 });
  }
  return { bars: [...map.values()].sort((a,b) => a.time-b.time), sha };
}
function eligibleDays(bars: any[], start: number, end: number) {
  const ds = new Set<string>();
  for (const b of bars) {
    if (b.time < start || b.time > end || isXauMarketClosedUtc(b.time,b)) continue;
    const dt = new Date(b.time), wd = dt.getUTCDay(), minutes = dt.getUTCHours()*60+dt.getUTCMinutes();
    if (wd > 0 && wd < 6 && minutes >= 390 && minutes < 1050) ds.add(day(b.time));
  }
  return [...ds].sort();
}
function median(a:number[]) {const s=[...a].sort((x,y)=>x-y); return s.length?s[Math.floor(s.length/2)]:0;}
export function featureIndex(bars:any[]) {
  const agg=new MtfRingAggregator(1000000), out:any={"5m":[],"15m":[],"1h":[]};
  for(const b of bars) {
    if(isXauMarketClosedUtc(b.time,b)) continue;
    const {closed}=agg.ingest1m(b);
    for(const tf of ["5m","15m","1h"]) if(closed[tf]) out[tf].push({...closed[tf],availableAt:Math.max(closed[tf].time+TF_MS[tf],b.time+60000)});
  }
  const at=(tf:string,t:number)=>{const a=out[tf];let lo=0,hi=a.length-1,ans=-1;while(lo<=hi){const m=(lo+hi)>>1;if(a[m].availableAt<=t){ans=m;lo=m+1;}else hi=m-1;}return ans;};
  const cache=new Map<number,any>();
  return (t:number)=>{
    if(cache.has(t)) return cache.get(t);
    const i5=at("5m",t),i15=at("15m",t),i1=at("1h",t),m5=out["5m"],m15=out["15m"],h1=out["1h"];
    const b=m5[i5], p5=m5.slice(Math.max(0,i5-20),i5),p15=m15.slice(Math.max(0,i15-25),i15-5),last15=m15.slice(Math.max(0,i15-7),i15+1);
    if(!b||p5.length<20||p15.length<20||last15.length<8) {const f={regime:"INSUFFICIENT",direction:"NONE",m5:b,h1:h1[i1]};cache.set(t,f);return f;}
    const mr5=median(p5.map(x=>x.high-x.low)),mr15=median(p15.map(x=>x.high-x.low));
    const range=b.high-b.low, body=range>0?Math.abs(b.close-b.open)/range:0;
    const prior6=p5.slice(-6),bull=b.close>b.open,bear=b.close<b.open;
    const up=b.close>Math.max(...prior6.map(x=>x.high)),dn=b.close<Math.min(...prior6.map(x=>x.low));
    const exp=range>=1.5*mr5&&body>=0.6&&(up||dn);
    const prev=m5[i5-1],priorPrev=m5.slice(Math.max(0,i5-7),i5-1),zoneBefore=m15.slice(Math.max(0,i15-6),i15);
    const zoneHi=zoneBefore.length===6?Math.max(...zoneBefore.map(x=>x.high)):Infinity;
    const zoneLo=zoneBefore.length===6?Math.min(...zoneBefore.map(x=>x.low)):-Infinity;
    const prevRange=prev?prev.high-prev.low:0;
    const prevBody=prevRange>0?Math.abs(prev.close-prev.open)/prevRange:0;
    const failedBull=prev&&priorPrev.length===6&&prevBody>=0.6&&prevRange>=1.5*mr5&&prev.close>Math.max(...priorPrev.map(x=>x.high))&&prev.close>zoneHi&&b.close<=zoneHi&&b.close>=zoneLo;
    const failedBear=prev&&priorPrev.length===6&&prevBody>=0.6&&prevRange>=1.5*mr5&&prev.close<Math.min(...priorPrev.map(x=>x.low))&&prev.close<zoneLo&&b.close>=zoneLo&&b.close<=zoneHi;
    const recent6=m15.slice(i15-5,i15+1), comp=median(recent6.map(x=>x.high-x.low))<=0.7*mr15 && Math.max(...recent6.map(x=>x.high))-Math.min(...recent6.map(x=>x.low))<=2*mr15;
    const net=last15[7].close-last15[0].close, travel=last15.slice(1).reduce((s,x,j)=>s+Math.abs(x.close-last15[j].close),0),eff=travel>0?Math.abs(net)/travel:0;
    let regime="CHOPPY", direction="NONE";
    if(failedBull||failedBear){regime="FAILED_EXPANSION";direction=failedBull?"SHORT":"LONG";}
    else if(exp) {regime=bull?"BULLISH_EXPANSION":"BEARISH_EXPANSION";direction=bull?"LONG":"SHORT";}
    else if(comp) regime="VOLATILITY_COMPRESSION";
    else if(eff>=0.55&&Math.abs(net)>=2*mr15){regime=net>0?"ORDERLY_BULLISH_TREND":"ORDERLY_BEARISH_TREND";direction=net>0?"LONG":"SHORT";}
    else if(eff<=0.25)regime="BALANCED_RANGE";
    const f={regime,direction,m5:b,h1:h1[i1],eff,body,medianM5Range:mr5,medianM15Range:mr15};cache.set(t,f);return f;
  };
}
function route(d:any,f:any) {
  if(d.playbookId==="TREND_VALUE_PULLBACK") return f.direction===d.direction&&(f.regime.includes("EXPANSION")||f.regime.includes("TREND"));
  if(d.playbookId==="RANGE_SWEEP_REVERSION") return f.regime==="BALANCED_RANGE"||f.regime==="VOLATILITY_COMPRESSION"||(f.regime==="FAILED_EXPANSION"&&f.direction===d.direction);
  return false;
}
function quality(d:any,f:any) {
  const b=f.m5; if(!b)return false;
  const risk=d.direction==="LONG"?d.intendedEntry-d.stopLoss:d.stopLoss-d.intendedEntry;
  const reward=d.direction==="LONG"?d.takeProfit-d.intendedEntry:d.intendedEntry-d.takeProfit;
  const range=b.high-b.low,body=range>0?Math.abs(b.close-b.open)/range:0;
  const closeLocation=range>0?(b.close-b.low)/range:0.5;
  return risk>0&&reward/risk>=1.15&&body>=0.5&&(d.direction==="LONG"?b.close>b.open&&closeLocation>=0.65:b.close<b.open&&closeLocation<=0.35);
}
function stats(ts: any[], days: string[]) {
  const w = ts.filter(t=>t.netR>0).length, l=ts.filter(t=>t.netR<0).length, be=ts.length-w-l;
  const gain=ts.reduce((s,t)=>s+Math.max(t.netR,0),0), loss=ts.reduce((s,t)=>s+Math.max(-t.netR,0),0);
  let cum=0, peak=0, dd=0, eq=100, peakEq=100, ddEq=0, streak=0, maxStreak=0;
  for (const t of ts) { cum+=t.netR; peak=Math.max(peak,cum); dd=Math.max(dd,peak-cum); eq*=1+t.netR*0.0025; peakEq=Math.max(peakEq,eq); ddEq=Math.max(ddEq,100*(peakEq-eq)/peakEq); streak=t.netR<0?streak+1:0; maxStreak=Math.max(maxStreak,streak); }
  const perDay=new Map<string,number>(); for(const t of ts) perDay.set(t.day,(perDay.get(t.day)??0)+1);
  const dc=[0,0,0,0,0]; for(const d of days) dc[Math.min(4,perDay.get(d)??0)]++;
  return { trades: ts.length, wins:w, losses:l, breakevens:be, wrPct:ts.length?round(w/ts.length*100,2):0, fullTpRate:ts.length?round(ts.filter(t=>t.exitReason==="TP").length/ts.length*100,2):0, profitFactor:loss?round(gain/loss,2):0, netR:round(cum,2), averageR:ts.length?round(cum/ts.length,4):0, maxDrawdownR:round(dd,2), maxEquityDrawdownPct:round(ddEq,2), maxConsecutiveLosses:maxStreak, averageTradesPerDay:days.length?round(ts.length/days.length,2):0, days0:dc[0],days1:dc[1],days2:dc[2],days3:dc[3],days4:dc[4], days3to4Pct:days.length?round((dc[3]+dc[4])*100/days.length,2):0, positiveMonths:[...months].filter(m=>ts.filter(t=>t.month===m).reduce((s,t)=>s+t.netR,0)>0).length, netRExDec:round(ts.filter(t=>t.month!=="2026-12").reduce((s,t)=>s+t.netR,0),2) };
}
function main() {
  fs.mkdirSync(dir,{recursive:true}); const {bars,sha}=loadRaw();
  if(bars.length!==332703) throw Error(`raw bar count ${bars.length}`);
  const ss=segments.map(([id,w,s,e])=>{const wm=Date.parse(w), sm=Date.parse(s), em=Date.parse(e); const bs=bars.filter(b=>b.time>=wm&&b.time<=em); return {id,sm,em,bars:bs,days:eligibleDays(bs,sm,em),features:featureIndex(bs)};});
  const days=ss.flatMap(s=>s.days).sort(); if(days.length!==170) throw Error(`eligible days ${days.length}`);
  const base=resolveScalpProfile("XAUUSD","V4_5_COMPOUNDER").overrides;
  const overrides={...base}; delete overrides.costPreset; delete overrides.signalGateReferenceCostPreset;
  const runs:Record<string,any>={};
  const previousPath=path.join(dir,"runner-summary.json");
  const previous=fs.existsSync(previousPath)?JSON.parse(fs.readFileSync(previousPath,"utf8")):null;
  const priorDaily=fs.existsSync(path.join(dir,"12_DAILY_SIGNAL_COMPARISON.csv"))?fs.readFileSync(path.join(dir,"12_DAILY_SIGNAL_COMPARISON.csv"),"utf8").trim().split(/\r?\n/).slice(1).map(x=>x.split(",")):[];
  for(const spec of specs) {
    if(spec.id==="E06") {
      const p4=JSON.parse(fs.readFileSync(path.join(dir,"p4-summary.json"),"utf8"));
      if(p4.candidates!==0||p4.executed!==0) throw Error("P4 has signals; combined injection required before comparison");
      runs[spec.id]={spec,detected:0,rejected:0,generated:0,pending:0,overlap:0,trades:[],signalsByDay:new Map(),stats:stats([],days)};
      continue;
    }
    const old=previous?.comparisons?.find((x:any)=>x.experimentId===spec.id);
    const ck=path.join(dir,`checkpoint-${spec.id}.json`);
    if(old&&fs.existsSync(ck)) {
      const saved=JSON.parse(fs.readFileSync(ck,"utf8"));
      if(saved.sha!==sha) throw Error("CHECKPOINT_INPUT_MISMATCH "+spec.id);
      runs[spec.id]={spec,detected:old.detected,rejected:old.detected-old.generatedSignals,generated:old.generatedSignals,pending:old.pending,overlap:old.overlapping,trades:saved.trades,signalsByDay:new Map(priorDaily.filter(x=>x[0]===spec.id).map(x=>[x[1],+x[2]])),stats:stats(saved.trades,days)};
      console.log(spec.id,"restored from checked checkpoint");
      continue;
    }
    const trades:any[]=[], sigDay=new Map<string,number>(); let detected=0,rejected=0,generated=0,pending=0,overlap=0;
    for(const seg of ss) {
      const res=analyzeMergedCandlesStartToEnd({instrument:"XAUUSD",mode:"SCALP",candles1m:seg.bars,analysisStartMs:seg.sm,analysisEndMs:seg.em,riskPctOverride:0.25,costModel:zeroCost,strategyOverrides:overrides,autoApprovePolicy:base.autoApprovePolicy,researchAdmission: spec.admission==="baseline" ? undefined : (d,t,admitted)=>{
        if(spec.admission==="regime"||spec.admission==="entry"||spec.admission==="regime_entry"||spec.admission==="selective_regime_entry") {
          const p3long=d.playbookId==="RANGE_SWEEP_REVERSION"&&d.direction==="LONG";
          if(!admitted && !(spec.admission==="selective_regime_entry"&&p3long&&d.deskRecommendation!=="AUTO_VETO"&&d.setupGrade!=="C")) return false;
          const f=seg.features(t);
          return (spec.admission==="entry"||route(d,f))&&(spec.admission==="regime"||quality(d,f));
        }
        if(admitted) return true;
        if(d.deskRecommendation==="AUTO_VETO"||d.setupGrade==="C") return false;
        const p3long=d.playbookId==="RANGE_SWEEP_REVERSION"&&d.direction==="LONG";
        return spec.admission==="all" || (spec.admission==="p3long"&&p3long) || (spec.admission==="other"&&!p3long);
      }});
      const cs=res.candidates.filter(c=>c.resolvedAt>=seg.sm&&c.resolvedAt<=seg.em&&months.has(month(c.resolvedAt)));
      const signals=res.signals.filter(d=>{const t=d.triggerCandleTime+TF_MS[d.triggerTimeframe];return t>=seg.sm&&t<=seg.em&&months.has(month(t));});
      const phys=new Map(res.signalPhysics.map(p=>[p.dossierId,p]));
      detected+=cs.length; rejected+=cs.filter(c=>c.status!=="CONFIRMED_SIGNAL").length; generated+=signals.length;
      for(const d of signals) {
        const decision=d.triggerCandleTime+TF_MS[d.triggerTimeframe]; sigDay.set(day(decision),(sigDay.get(day(decision))??0)+1);
        const p=phys.get(d.id); if(!p) continue;
        if(p.simStatus==="WIN"||p.simStatus==="LOSS"||p.simStatus==="BREAKEVEN") {
          if(!months.has(month(p.fillTime)))continue;
          trades.push({experimentId:spec.id,tradeId:d.id,segmentId:seg.id,decisionTimeIso:new Date(decision).toISOString(),fillTimeIso:new Date(p.fillTime).toISOString(),exitTimeIso:new Date(p.exitTime).toISOString(),month:month(p.fillTime),day:day(p.fillTime),playbookId:d.playbookId,direction:d.direction,session:d.session,fillPrice:p.fillPrice,stopLoss:d.stopLoss,takeProfit:d.takeProfit,exitReason:p.exitReason,netR:p.netR,convictionScore:d.convictionScore,setupGrade:d.setupGrade,plannedRR:d.netRR});
        } else if(p.overlapSkipped) overlap++; else pending++;
      }
      console.log(spec.id,seg.id,"trades",trades.length,"heapMB",round(process.memoryUsage().heapUsed/1048576,1));
    }
    trades.sort((a,b)=>a.fillTimeIso.localeCompare(b.fillTimeIso));
    const s=stats(trades,days); runs[spec.id]={spec,detected,rejected,generated,pending,overlap,trades,signalsByDay:sigDay,stats:s};
    fs.writeFileSync(path.join(dir,`checkpoint-${spec.id}.json`),JSON.stringify({sha,summary:s,trades}));
  }
  const b=runs.E00; if(b.trades.length!==336||b.stats.wins!==166||b.stats.losses!==169||b.stats.breakevens!==1||b.stats.netR!==36.84||b.generated!==536||b.pending!==136||b.overlap!==64||b.detected!==1086||b.rejected!==550) throw Error("BASELINE_PARITY_FAILURE "+JSON.stringify({summary:b.stats,detected:b.detected,rejected:b.rejected,generated:b.generated,pending:b.pending,overlap:b.overlap}));
  const baseIds=new Map(b.trades.map(t=>[t.tradeId,t]));
  const comparisons=specs.map(spec=>{const r=runs[spec.id], ids=new Map(r.trades.map(t=>[t.tradeId,t]));return {experimentId:spec.id,detected:r.detected,uniqueOpportunities:r.detected,generatedSignals:r.generated,pending:r.pending,approvedNonoverlap:r.trades.length,overlapping:r.overlap,...r.stats,originalWinnersRetained:b.trades.filter(t=>t.netR>0&&ids.has(t.tradeId)).length,originalWinnersLost:b.trades.filter(t=>t.netR>0&&!ids.has(t.tradeId)).length,originalLossesAvoided:b.trades.filter(t=>t.netR<0&&!ids.has(t.tradeId)).length,additionalWinners:r.trades.filter(t=>t.netR>0&&!baseIds.has(t.tradeId)).length,additionalLosses:r.trades.filter(t=>t.netR<0&&!baseIds.has(t.tradeId)).length,averageRawSignalsPerDay:round(r.generated/170,2)};});
  csv("03_SELECTIVE_PENDING_RESULTS.csv",comparisons);
  csv("19_COMPLETE_TRADE_LEDGERS.csv",specs.flatMap(s=>runs[s.id].trades));
  csv("11_MONTHLY_COMPARISON.csv",specs.flatMap(s=>[...months].map(m=>{const t=runs[s.id].trades.filter(t=>t.month===m), md=days.filter(d=>d.startsWith(m));return {experimentId:s.id,month:m,eligibleDays:md.length,...stats(t,md)};})));
  csv("12_DAILY_SIGNAL_COMPARISON.csv",specs.flatMap(s=>days.map(d=>{const t=runs[s.id].trades.filter(t=>t.day===d);return {experimentId:s.id,day:d,rawSignals:runs[s.id].signalsByDay.get(d)??0,executedTrades:t.length,netR:round(t.reduce((a,x)=>a+x.netR,0),4)};})));
  csv("13_PLAYBOOK_DIRECTION_COMPARISON.csv",specs.flatMap(s=>["TREND_VALUE_PULLBACK","RANGE_SWEEP_REVERSION"].flatMap(p=>["LONG","SHORT"].map(d=>{const t=runs[s.id].trades.filter(t=>t.playbookId===p&&t.direction===d);return {experimentId:s.id,playbookId:p,direction:d,...stats(t,days)};}))));
  csv("14_MATCHED_TRADE_DIFFERENCES.csv",specs.slice(1).flatMap(s=>{const r=runs[s.id],ids=new Map(r.trades.map(t=>[t.tradeId,t]));return [...b.trades.filter(t=>!ids.has(t.tradeId)).map(t=>({experimentId:s.id,diffType:t.netR>0?"ORIGINAL_WIN_DISPLACED":"ORIGINAL_LOSS_AVOIDED",...t})),...r.trades.filter(t=>!baseIds.has(t.tradeId)).map(t=>({experimentId:s.id,diffType:t.netR>0?"ADDITIONAL_WIN":"ADDITIONAL_LOSS",...t}))];}));
  fs.writeFileSync(path.join(dir,"runner-summary.json"),JSON.stringify({sha,rawBars:bars.length,eligibleDays:days.length,comparisons},null,2));
  console.log(JSON.stringify(comparisons,null,2));
}
if (process.argv[1]?.endsWith("research-runner.ts")) main();
