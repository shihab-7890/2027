// @ts-nocheck
/** Recompute causal shadow classifications for all baseline signals/trades. */
import fs from "node:fs";import path from "node:path";
import { featureIndex } from "./research-runner";
const root=path.resolve("data/audit/phase10c-11");
const raw=fs.readFileSync("data/audit/eight-month-diagnosis/02_RAW_1M_CANDLES.csv","utf8").split(/\r?\n/);
const bars=[];for(const ln of raw.slice(1)){if(!ln)continue;const c=ln.split(","),t=+c[0];if(t>=Date.parse("2026-12-30"))continue;bars.push({time:t,open:+c[2],high:+c[3],low:+c[4],close:+c[5],volume:+c[6],completeness:1});}
const spans=[["2024-12-08","2025-02-28T23:59:59.999Z"],["2025-12-08","2026-04-30T23:59:59.999Z"],["2026-07-08","2026-08-31T23:59:59.999Z"],["2026-11-07","2026-12-29T23:59:59.999Z"]].map(x=>x.map(Date.parse));
const trades=JSON.parse(fs.readFileSync(path.join(root,"checkpoint-E00.json"),"utf8")).trades;
const rows=[];for(const [a,b] of spans){const f=featureIndex(bars.filter(x=>x.time>=a&&x.time<=b));for(const t of trades){const ms=Date.parse(t.decisionTimeIso);if(ms<a||ms>b)continue;const c=f(ms);rows.push({tradeId:t.tradeId,month:t.month,decisionTimeIso:t.decisionTimeIso,playbookId:t.playbookId,direction:t.direction,regime:c.regime,regimeDirection:c.direction,m5BodyRatio:c.body??"",m15DirectionalEfficiency:c.eff??"",netR:t.netR,win:+(t.netR>0)});}}
if(rows.length!==336)throw Error(`context count ${rows.length}`);
const h=Object.keys(rows[0]),q=(x:any)=>String(x??"").replaceAll('"','""');fs.writeFileSync(path.join(root,"05_MARKET_REGIME_ANALYSIS.csv"),[h.join(","),...rows.map(r=>h.map(k=>`"${q(r[k])}"`).join(","))].join("\n")+"\n");
console.log("causal context rows",rows.length);
