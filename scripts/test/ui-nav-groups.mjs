import { start } from '../pwlib.mjs';
const b=await start(); const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const routes=[
  ['/','概览'], ['/llm/apps','AI 可观测'], ['/apm/services?type=standard','APM'],
  ['/llm/traces','AI 可观测'], ['/sessions','AI 可观测'],
  ['/quality?tab=evals','AI 可观测'], ['/quality?tab=prompts','AI 可观测'], ['/quality?tab=experiments','AI 可观测'],
  ['/llm/agents','AI 可观测'], ['/llm/monitors','AI 可观测'], ['/monitors?kind=eval_schedule','AI 可观测'],
  ['/annotations','AI 可观测'],
  ['/apm/traces','APM'], ['/apm/exceptions','APM'], ['/apm/service-map','APM'],
  ['/logs','日志'], ['/metrics','指标'], ['/containers','基础设施'], ['/databases','基础设施'], ['/middleware','基础设施'], ['/hosts/node-prod-01','基础设施'],
  ['/alerts','告警'], ['/monitors','告警'], ['/monitors?kind=metric','告警'], ['/automations','告警'], ['/slo','告警'],
  ['/datasources','平台'], ['/cost','平台'], ['/platform/storage','平台'], ['/platform/access','平台'],
];
const fails=[];
for (const [r, want] of routes) {
  await b.nav(B+'/#'+r); await sleep(1500);
  const g = await b.ev(`(()=>{const el=document.querySelector('.rail-group.active .rail-l1-label');return el?el.textContent.trim():'(none)'})()`);
  const ok = g === want;
  if (!ok) fails.push([r, want, g]);
  console.log((ok?'PASS  ':'FAIL  ') + r.padEnd(28) + ' → ' + g + (ok?'':'  期望 '+want));
}
// 详情页：LLM 服务详情（直接深链）与 LLM 链路详情（从列表点行）
await b.nav(B+'/#/llm/apps'); await sleep(2200);
let svc = '';
for (let i=0;i<30;i++){ svc = String(await b.ev(`document.querySelector('.tbl tbody tr .entity-name')?.textContent || ''`)).trim(); if (svc || await b.ev(`!!document.querySelector('.empty')`)) break; await sleep(400); }
await b.nav(B+'/#/llm/apps/' + encodeURIComponent(svc || 'x')); await sleep(1800);
const svcHash = await b.ev('location.hash');
const g1 = await b.ev(`document.querySelector('.rail-group.active .rail-l1-label')?.textContent.trim()`);
console.log((g1==='AI 可观测'?'PASS  ':'FAIL  ')+'LLM 服务 → 服务详情 '+svcHash+' → '+g1);
if (g1!=='AI 可观测') fails.push([svcHash,'AI 可观测',g1]);
await b.nav(B+'/#/llm/traces'); await sleep(2200);
for (let i=0;i<30;i++){ if (await b.ev(`document.querySelectorAll('.tbl tbody tr, [data-testid="traces-card"]').length`) > 0) break; await sleep(400); }
await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr')||document.querySelector('[data-testid="traces-card"]');tr&&tr.click();return 1})()`);
await sleep(1500);
const peek = await b.ev(`!!document.querySelector('[data-testid="trace-peek"]')`);
if (peek) await b.ev(`document.querySelector('[data-testid="trace-peek-open"]')?.click()`);
await sleep(1500);
const trHash = await b.ev('location.hash');
const g2 = await b.ev(`document.querySelector('.rail-group.active .rail-l1-label')?.textContent.trim()`);
console.log((g2==='AI 可观测'?'PASS  ':'FAIL  ')+'LLM 链路详情 '+trHash+' → '+g2);
if (g2!=='AI 可观测') fails.push([trHash,'AI 可观测',g2]);
// 详情页归属（直接打开）
const details = [
  ['/sessions/sess-A','AI 可观测'], ['/experiments/x','AI 可观测'],
  ['/apm/exceptions/error_rate:all','APM'], ['/alerts/al_x/context','告警'],
  ['/containers/api-1','基础设施'],
];
for (const [r, want] of details) {
  await b.nav(B+'/#'+r); await sleep(1400);
  const g = await b.ev(`document.querySelector('.rail-group.active .rail-l1-label')?.textContent.trim() || '(none)'`);
  const ok = g === want;
  if (!ok) fails.push([r, want, g]);
  console.log((ok?'PASS  ':'FAIL  ')+'详情 '+r.padEnd(28)+' → '+g+(ok?'':'  期望 '+want));
}
console.log('\n失败:', fails.length ? JSON.stringify(fails) : '无');
b.close(); process.exit(fails.length?1:0);
