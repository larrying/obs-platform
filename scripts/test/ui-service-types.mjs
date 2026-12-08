// 服务类型（落库）：分类与窗口无关 / 人工覆盖 / 详情 tab 随 profile
import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};

const types=await (await fetch(B+'/api/v1/service-types')).json();
chk('接口返回落库的服务类型', Array.isArray(types.services) && types.services.length>0, JSON.stringify(types.services).slice(0,200));
chk('LLM 服务被标为 llm', (types.services||[]).some(t=>t.type==='llm'), JSON.stringify((types.services||[]).slice(0,4)));

// 不同窗口下，LLM 应用的集合应一致（分类不随窗口跳）
const listLLM=async (hash)=>{
  await b.nav(B+'/?'+Date.now()+'#'+hash); await sleep(2400);
  return b.ev(`[...document.querySelectorAll('.tbl tbody tr')].map(tr=>tr.children[0]?.innerText.trim().split('\\n')[0]).filter(Boolean)`);
};
const at6h=await listLLM('/llm/apps?win=6h');
const at24h=await listLLM('/llm/apps?win=24h');
chk('切换窗口后 LLM 应用集合一致（分类不随窗口跳）', JSON.stringify(at6h)===JSON.stringify(at24h), `6h=${JSON.stringify(at6h)} 24h=${JSON.stringify(at24h)}`);

// 人工覆盖：把普通服务标成 llm → LLM 应用里出现
const before=at6h.length;
await fetch(B+'/api/v1/service-types',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'manual-svc',type:'llm'})});
const after=await listLLM('/llm/apps?win=15m');
const hasManual=(await (await fetch(B+'/api/v1/service-types')).json()).services.some(t=>t.name==='manual-svc'&&t.type==='llm');
chk('人工改类型会落库', hasManual===true, JSON.stringify(after).slice(0,120));
if (hasManual) await fetch(B+'/api/v1/service-types',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'manual-svc',type:'standard'})});

// 详情页 tab 随 profile：同一个服务，用 ?type= 切换两种视角
await b.nav(B+'/?'+Date.now()+'#/apps/llm-bot'); await sleep(2400);
const svcTabs=await b.ev(`[...document.querySelectorAll('button.tab')].map(x=>x.textContent)`);
// 2026-12 改版：服务详情只保留「分析视图」5 个 tab（对齐 SigNoz 的 Overview/DB/External + 指标/操作），
// LLM 从 tab 改为头部跳转按钮（/llm/apps?service=），因为 LLM 调用本身是链路数据、由链路/LLM 页承担。
chk('服务详情 tab = 概览/指标/外部调用/数据库调用/操作（LLM 改为头部跳转）',
  ['概览','指标','外部调用','数据库调用','操作'].every(x => (svcTabs||[]).some(t => String(t).startsWith(x))),
  JSON.stringify(svcTabs));
const llmJump = await b.ev(`!!document.querySelector('[data-testid="svc-goto-llm"]')`);
chk('服务详情头部保留 LLM 应用入口', llmJump === true, String(llmJump));
const hasLink=await b.ev(`[...document.querySelectorAll('button')].some(x=>/LLM 应用/.test(x.textContent))`);
chk('服务详情提供「LLM 应用 →」入口（Correlate with APM）', hasLink===true, '');
if (hasLink) {
  await b.ev(`(()=>{const btn=[...document.querySelectorAll('button')].find(x=>/LLM 应用/.test(x.textContent));btn&&btn.click();return 1})()`);
  await sleep(1600);
  chk('入口跳到 LLM 应用清单并按服务过滤', /llm\/apps\?service=/.test(String(await b.ev('location.hash'))), await b.ev('location.hash'));
}

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
