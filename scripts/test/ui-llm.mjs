import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start();
await b.ev(`localStorage.removeItem('obs:win')`); const res=[];
const poll=async(fn,ms=15000,step=400)=>{const t0=Date.now();while(Date.now()-t0<ms){if(await fn())return true;await sleep(step);}return false;};
const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const api=async(p)=>{const r=await fetch(B+'/api/v1'+p);return await r.json();};
const text=()=>b.ev('document.body.innerText');

// 系统是强制单选作用域：这里固定看 S支付平台（12 条链路 / 2 错误 / 1800 token）
const SYSID=(await api('/namespaces')).namespaces.find(x=>x.name==='S支付平台')?.id || '';
const SYS=SYSID;
// localStorage 必须写到目标 origin 上：先打开页面再写，否则写到 about:blank
await b.nav(B+'/#/'); await sleep(1500);
await b.ev(`localStorage.setItem('obs:namespace', ${JSON.stringify(SYSID)})`);
const ov=(await api('/overview?from=6h&namespace='+encodeURIComponent(SYS))).overview;
// 1) 概览
await b.nav(B+'/#/?namespace='+encodeURIComponent(SYS));
// 概览页同时拉 /overview、/series、/breakdown，数据没回来时只画出第一张卡（可用性）。
// 固定 sleep 会偶发断言在"半渲染"状态上 —— 这里轮询等 KPI 区出现「链路」。
let t='';
for (let i=0;i<40;i++){
  t=await text();
  if (t.includes('链路') && /\b12\b/.test(t)) break;
  await sleep(300);
}
chk('概览 链路数 12（当前系统）', /\b12\b/.test(t) && t.includes('链路'), t.slice(0,80));
chk('概览 错误率 16.67%', /16\.(67|7)%/.test(t), t.match(/\d+(\.\d+)?%/g)?.join(','));
chk('概览 p95 = ' + ov.p95 + 'ms', t.includes((ov.p95/1000).toFixed(2)+'s')||t.includes(ov.p95+'ms'), 'p95='+ov.p95);

// 2) LLM 链路（canonical /llm/traces；旧 /traces?filter=kind:llm 会重定向到这里）
await b.nav(B+'/#/llm/traces');
await poll(async () => (await b.ev(`document.querySelectorAll('[data-testid="traces-card"]').length`)) > 0, 20000);
const llmPage = await b.ev(`(()=>({
  hash: location.hash,
  chip: document.querySelector('[data-testid="traces-llm-view"]')?.innerText || '',
  cards: document.querySelectorAll('[data-testid="traces-card"]').length,
  heads: [...document.querySelectorAll('.sg-th')].map(x => x.innerText.trim()),
}))()`);
chk('LLM 链路走 /llm/traces 并显示「LLM 视图」',
  /^#\/llm\/traces/.test(llmPage.hash) && llmPage.chip === 'LLM 视图', JSON.stringify(llmPage).slice(0, 140));
// 默认列要切到「表格」视图才能读表头（列表视图是卡片，没有列）
// 直接以 panel=table 进入（点击切换在测试机上有重查询时序问题，URL 进入更稳定）
await b.nav(B+'/#/apm/traces?filter=kind%3Allm&panel=table');
await sleep(2200);
const tableHeads = await b.ev(`[...document.querySelectorAll('.sg-th')].map(x => x.innerText.replace(/[↕↑↓]/g,'').trim())`);
chk('LLM 视图默认列含 模型 / Token / 成本',
  ['模型', 'Token', '成本'].every(h => tableHeads.some(x => x.startsWith(h))), JSON.stringify(tableHeads));
// 命中数 = 接口（同一系统 + kind:llm）
// 命中数 = 接口 total（用文本包含判断，避免 number 解析链上的偶发空值）
const llmApi = await api('/apm/traces?from=6h&limit=1&namespace=' + encodeURIComponent(SYS) + '&query=' + encodeURIComponent('kind:llm'));
let llmHitText = '';
for (let i = 0; i < 50; i++) {
  llmHitText = String(await b.ev(`(document.querySelector('[data-testid="traces-hit-count"]')||{}).innerText||''`));
  if (llmHitText.includes(String(llmApi.total))) break;
  await sleep(400);
}
chk('LLM 视图命中数 = 接口 total', llmHitText.includes(`${llmApi.total} 条`), `ui="${llmHitText.replace(/\n/g,' ')}" api=${llmApi.total}`);

// 点卡片 → 链路详情（先切回列表视图；表格视图没有卡片）
await b.ev(`(()=>{document.querySelector('[data-testid="traces-panel-list"]')?.click();return 1})()`);
await sleep(1500);
await b.ev(`(()=>{document.querySelector('[data-testid="traces-card"]')?.click();return 1})()`);
await sleep(1800);
const went = await b.ev(`(()=>({hash: location.hash, wf: !!document.querySelector('.wf')}))()`);
chk('LLM 链路点卡片直达详情瀑布', went.wf === true || /\/trace\//.test(went.hash), JSON.stringify(went));

// 3) 服务
await b.nav(B+'/#/llm/apps'); await sleep(2500);
const appTxt=await text();
const appKpi = await b.ev(`(()=>{const k=[...document.querySelectorAll('.kpi')].find(x=>x.querySelector('.kpi-label')?.textContent.trim()==='服务数'); return k?.querySelector('.kpi-value')?.textContent.trim()||''})()`);
chk('应用与智能体：应用 Tab 显示当前系统的 1 个服务', appTxt.includes('应用与智能体') && appKpi === '1', `kpi=${appKpi} text=${appTxt.slice(0,80)}`);
chk('服务 llm-bot 请求 12 / 错误率 16.67%', /llm-bot[\s\S]{0,120}12[\s\S]{0,20}16\.67%/.test(appTxt), '');

chk('服务 p95 精确 2.10s', appTxt.includes('2.10s'), appTxt.match(/\d\.\d\ds/g));

// 4) 会话
await b.nav(B+'/#/sessions'); await sleep(2000);
const sessTxt=await text();
chk('会话 3 个（当前系统的会话，系统作用域已生效）', sessTxt.includes('3 个会话'), sessTxt.slice(0,80));
const turns = await b.ev(`(()=>{const hs=[...document.querySelectorAll('.tbl thead th')].map(x=>x.textContent.trim());const i=hs.findIndex(h=>h.includes('轮次'));return [...document.querySelectorAll('.tbl tbody tr')].map(tr=>i>=0?tr.children[i]?.textContent.trim():'')})()`);
const sessApi = await api('/sessions?from=6h&limit=500&namespace=' + encodeURIComponent(SYS));
// 进入会话详情，验证「对话视图」真的渲染问答（此前 preview 恒空 → 该开关是死功能）
await b.ev(`(()=>{document.querySelector('.tbl tbody tr')?.click();})()`); await sleep(2200);
const conv = await b.ev(`(()=>{const t=document.body.innerText; return {q:(t.match(/问 /g)||[]).length, a:(t.match(/答 /g)||[]).length}})()`);
chk('会话对话视图显示问答（Langfuse transcript 等价）', conv.q>=3 && conv.a>=3, JSON.stringify(conv));
await b.nav(B+'/#/sessions'); await sleep(1500);
const expTurns = (sessApi.sessions || []).map(s => String(s.turns)).sort();
chk('会话表 轮次列与接口一致', (turns||[]).length===3 && [...turns].sort().join(',')===expTurns.join(','), JSON.stringify({ ui: turns, api: expTurns }));
const sessCost = await b.ev(`(()=>{const hs=[...document.querySelectorAll('.tbl thead th')].map(x=>x.textContent.trim());const i=hs.findIndex(h=>h.includes('成本'));return [...document.querySelectorAll('.tbl tbody tr')].map(tr=>i>=0?tr.children[i]?.textContent.trim():'')})()`);
chk('会话表 成本非 0', (sessCost||[]).every(v=>v && v!=='$0.0000'), JSON.stringify(sessCost));

// 6) 评估
await b.nav(B+'/#/quality?tab=evals&win=6h'); await sleep(2500);
const qTxt=await text();
// 与接口对齐（库里可能有多批数据，不写死 120）
const scApi=(await api('/evaluations/scores?from=6h&limit=1&namespace='+encodeURIComponent(SYS)));
chk('评估条数与接口一致', qTxt.includes(`${scApi.total} 条评分`), `ui=${qTxt.match(/\d+ 条评分/g)?.join()} api=${scApi.total}`);

// 7) LLM 视图与 APM 是同一实现：四视图齐全、切换视图保留 filter
await b.nav(B+'/#/llm/traces');
await poll(async () => (await b.ev(`document.querySelectorAll('[data-testid="traces-card"]').length`)) > 0, 20000);
const panels = await b.ev(`[...document.querySelectorAll('[data-testid^="traces-panel-"]')].map(x=>x.getAttribute('data-testid'))`);
await b.ev(`(()=>{document.querySelector('[data-testid="traces-panel-table"]')?.click();return 1})()`);
await sleep(1500);
const afterPanel = await b.ev(`(()=>({hash: location.hash, table: !!document.querySelector('.sg-table')}))()`);
chk('LLM 视图保留四视图（列表/表格/时序/火焰）', panels.length === 4, JSON.stringify(panels));
chk('LLM 视图切到表格后 filter 仍保留', /kind%3Allm|kind:llm/.test(afterPanel.hash), afterPanel.hash);

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
