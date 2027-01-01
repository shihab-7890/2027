// @ts-nocheck
import fs from "node:fs";
import { featureIndex } from "./research-runner";
const lines=fs.readFileSync("data/audit/eight-month-diagnosis/02_RAW_1M_CANDLES.csv","utf8").split(/\r?\n/).slice(1);
const bars=[];
for(const ln of lines){if(!ln)continue;const c=ln.split(","),t=+c[0];if(t>=Date.parse("2025-02-01"))break;bars.push({time:t,open:+c[2],high:+c[3],low:+c[4],close:+c[5],volume:+c[6],completeness:1});}
const times=[Date.parse("2025-01-07T10:35:00Z"),Date.parse("2025-01-09T14:15:00Z"),Date.parse("2025-01-15T11:25:00Z"),Date.parse("2025-01-22T16:40:00Z")];
const full=featureIndex(bars);
let checks=0;
for(const t of times){
  const prefix=bars.filter(b=>b.time+60000<=t),mutated=bars.map(b=>b.time>=t?{...b,open:b.open+1000,high:b.high+1000,low:b.low+1000,close:b.close+1000}:b);
  const a=full(t),p=featureIndex(prefix)(t),m=featureIndex(mutated)(t);
  for(const x of [p,m]){
    if(a.regime!==x.regime||a.direction!==x.direction||a.body!==x.body||a.eff!==x.eff||a.m5?.time!==x.m5?.time)throw Error(`future dependency at ${new Date(t).toISOString()}`);
    checks++;
  }
}
console.log(`PASS ${checks} prefix and future mutation checks; decisions unaffected by future M1 OHLC`);
