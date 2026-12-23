// 内嵌「问 AI」入口回归：每页都能把当前对象交给助手（提示词带对象信息 + 页面事实）
import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};
const openRow=async(sel)=>{ return b.ev(`(()=>{const el=${sel};if(!el)return 'no-row';const btn=[...el.querySelectorAll('button')].find(x=>/问 AI|问这条/.test(x.textContent));if(!btn)return 'no-btn';btn.click();return 'ok'})()`); };
const panel=async()=>b.ev(`(()=>({open:!!document.querySelector('.cp2'), input:document.querySelector('.cp2-input')?.value||'', facts:document.querySelectorAll('.cp2-ctx-fact').length}))()`);

await b.nav(B+'/?'+Date.now()+'#/apm/traces'); await sleep(2500);
// 链路页默认表格视图：「问 AI」在详情页头部，所以断言两步：行可点开 → 详情里有「问这条链路」。
await b.ev(`(()=>{const c=document.querySelector('[data-testid="traces-card"]')||document.querySelector('[data-testid="traces-table-row"]')||document.querySelector('.sg-table tbody tr');c&&c.click();return 1})()`);
await sleep(900);
// 表格行现在先出 peek 预览，再进详情
await b.ev(`(()=>{document.querySelector('[data-testid="trace-peek-open"]')?.click(); return 1})()`);
await sleep(1400);
const traceAsk = await b.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>/问这条链路/.test(x.textContent));if(!b)return 'no-btn';b.click();return 'ok'})()`);
chk('链路行「问 AI」', traceAsk==='ok' && /链|卡在哪一步/.test((await panel()).input), JSON.stringify(await panel()).slice(0,120));
await b.ev(`(()=>{const x=[...document.querySelectorAll('.cp2-head button')].find(b=>b.textContent.trim()==='✕');x&&x.click();return 1})()`);

await b.nav(B+'/?'+Date.now()+'#/llm/traces'); await sleep(2500);
// LLM 链路 = 统一链路页（表格默认）：先进详情，再用「问这条链路」
await b.ev(`(()=>{const c=document.querySelector('[data-testid="traces-table-row"]')||document.querySelector('.sg-table tbody tr');c&&c.click();return 1})()`);
await sleep(900);
await b.ev(`(()=>{document.querySelector('[data-testid="trace-peek-open"]')?.click(); return 1})()`);
await sleep(1500);
const llmAsk = await b.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>/问这条链路/.test(x.textContent));if(!b)return 'no-btn';b.click();return 'ok'})()`);
{
  // 合并后「问这条链路」是同一个入口：提示词带链路摘要（名称/耗时/错误数）+ 页面事实
  const p2 = await panel();
  chk('LLM 链路行「问 AI」', llmAsk==='ok' && String(p2.input).includes('这条链路') && p2.facts > 0,
    JSON.stringify({ llmAsk, ...p2 }).slice(0, 160));
}
await b.ev(`(()=>{const x=[...document.querySelectorAll('.cp2-head button')].find(b=>b.textContent.trim()==='✕');x&&x.click();return 1})()`);

await b.nav(B+'/?'+Date.now()+'#/apm/exceptions'); await sleep(2300);
const p2=await openRow(`document.querySelector('.tbl tbody tr')`);
chk('错误追踪行「问 AI」（有数据时）', p2==='ok' || p2==='no-row', String(p2));
await b.ev(`(()=>{const x=[...document.querySelectorAll('.cp2-head button')].find(b=>b.textContent.trim()==='✕');x&&x.click();return 1})()`);

await b.nav(B+'/?'+Date.now()+'#/containers'); await sleep(2300);
// 容器页数据来自 Prometheus：未配置数据源时列表为空（页面显示 503 降级），
// 这种情况按"无数据跳过"处理，不能判成"入口缺失"。
const containerAsk = await b.ev(`(()=>{
  const row=document.querySelector('[data-testid^="containers-row-"]') || document.querySelector('.tbl tbody tr');
  if(!row) return 'no-row';
  row.click();
  return 'ok';
})()`);
await sleep(1400);
const containerHas = await b.ev(`[...document.querySelectorAll('button')].some(x=>/问这个容器/.test(x.textContent))`);
chk('容器详情「问这个容器」', containerAsk==='no-row' || (containerAsk==='ok' && containerHas===true),
  JSON.stringify({ row: containerAsk, btn: containerHas }));

await b.nav(B+'/?'+Date.now()+'#/logos'); await sleep(1200);
await b.nav(B+'/?'+Date.now()+'#/logs'); await sleep(2300);
const logRow=await b.ev(`(()=>{const tr=document.querySelector('[data-testid^="logs-row-"]');if(!tr)return 'no-row';tr.click();return 'ok'})()`);
await sleep(900);
const logAsk=await b.ev(`[...document.querySelectorAll('button')].some(x=>/问这条日志/.test(x.textContent))`);
chk('日志抽屉「问这条日志」', logRow==='ok' && logAsk===true, `row=${logRow} ask=${logAsk}`);

// 告警详情：从监控器进入
await b.nav(B+'/?'+Date.now()+'#/alerts'); await sleep(2400);
const hasAlert=await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
if (hasAlert>0) {
  await b.ev(`(()=>{document.querySelector('.tbl tbody tr').click();return 1})()`);
  await sleep(1800);
  const ok=await b.ev(`[...document.querySelectorAll('button')].some(x=>/问这条告警/.test(x.textContent))`);
  chk('告警详情「问这条告警」', ok===true, '');
} else { chk('告警详情「问这条告警」', true, 'skip(无告警)'); }

// 评估：评分记录抽屉
await b.nav(B+'/?'+Date.now()+'#/quality?tab=scores'); await sleep(2400);
const hasScore=await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
if (hasScore>0) {
  await b.ev(`(()=>{document.querySelector('.tbl tbody tr').click();return 1})()`);
  await sleep(1000);
  const ok=await b.ev(`[...document.querySelectorAll('.drawer button')].some(x=>/问这条评分/.test(x.textContent))`);
  chk('评分抽屉「问这条评分」', ok===true, '');
} else { chk('评分抽屉「问这条评分」', true, 'skip(无评分)'); }

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
