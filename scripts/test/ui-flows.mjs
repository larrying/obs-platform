import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};
const click=(tpl)=>b.ev(`(()=>{const el=[...document.querySelectorAll('button,a')].find(x=>x.textContent.trim().includes(${JSON.stringify(tpl)}));if(!el)return 'no';el.click();return 'ok'})()`);

// A1 LLM 服务（清单）→ 链路；服务（APM）→ 服务详情 → 返回
await b.nav(B+'/#/llm/apps'); await sleep(2600);
let r = await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');if(!tr)return 'no';tr.click();return 'ok'})()`);
await sleep(2000);
let h = await b.ev('location.hash');
chk('服务行 → 该服务的 LLM 链路（/llm/traces + service 过滤）',
  r==='ok' && /^#\/llm\/traces\?/.test(h) && /filter=.*service%3A|filter=.*service:/.test(h) && /panel=table/.test(h), h);
await b.nav(B+'/#/apm/services'); await sleep(2400);
r = await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');if(!tr)return 'no';tr.click();return 'ok'})()`);
await sleep(1800);
h = await b.ev('location.hash');
chk('服务名 → 服务详情', r==='ok' && /^#\/apm\/services\//.test(h), h);
await click('返回列表'); await sleep(1200);
// LLM 服务的详情是从 /apps?type=llm 进来的，返回时回到 LLM 服务清单（旧入口已重定向）
chk('服务详情「返回列表」回到对应列表', /#\/apm\/services$/.test(String(await b.ev('location.hash'))), await b.ev('location.hash'));

// A2 LLM 链路：行抽屉（先做，避免分组状态污染）+ 分组（统一 seg）
await b.nav(B+'/?'+Date.now()+'#/llm/traces'); await sleep(2800);
const poll=async(fn,ms=15000)=>{const t0=Date.now();while(Date.now()-t0<ms){if(await fn())return true;await sleep(400);}return false;};
await poll(async()=> (await b.ev(`document.querySelectorAll('.tbl tbody tr').length`))>0);
r = await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');if(!tr)return 'no-row';tr.click();return 'ok'})()`);
await sleep(1300);
const drawer = await b.ev(`!!document.querySelector('.drawer')`);
// 2026-12 改版（对齐 Langfuse peek）：点行先出右侧预览，预览里再进详情
await sleep(800);
const peekOpen = await b.ev(`!!document.querySelector('[data-testid="trace-peek"]')`);
await b.ev(`(()=>{document.querySelector('[data-testid="trace-peek-open"]')?.click(); return 1})()`);
await sleep(1200);
chk('LLM 链路点行先出预览，再从预览进详情',
  r==='ok' && peekOpen && String(await b.ev('location.hash')).startsWith('#/llm/traces/'),
  JSON.stringify({ peekOpen, hash: await b.ev('location.hash') }));

// 分组在统一链路页的「时序」视图（group=service|agent|…），与 APM 同一套控件
await b.nav(B+'/?'+Date.now()+'#/llm/traces?panel=timeseries&filter=kind%3Allm'); await sleep(2800);
r = await b.ev(`document.querySelector('[data-testid="traces-group-agent"]') ? 'found' : 'no-group-ui'`);
chk('LLM 视图的时序分组入口（agent）', r==='found', r);
await b.ev(`(()=>{const btn=document.querySelector('[data-testid="traces-group-agent"]');if(!btn)return 0;btn.click();return 1})()`);
await sleep(2200);
const gh = await b.ev('location.hash');
chk('分组就地渲染并写进 URL', String(gh).includes('group=agent'), gh);
const grouped = await b.ev(`document.querySelectorAll('.sg-panel-h, .chart-box').length`);
chk('分组后图表有内容（不是空白）', grouped > 0, String(grouped));

// A3 会话 → 详情 → 轮次 → 返回
await b.nav(B+'/#/sessions'); await sleep(2200);
r = await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');if(!tr)return 'no';tr.click();return 'ok'})()`);
await sleep(1800);
h = await b.ev('location.hash');
chk('会话行 → 会话详情', r==='ok' && h.startsWith('#/sessions/'), h);
const back2 = await click('返回列表');
await sleep(1200);
chk('会话详情「返回列表」', (await b.ev('location.hash')).startsWith('#/sessions'), await b.ev('location.hash'));

// A5 评估 → 评分记录 → 抽屉（理由/阈值/归因）
await b.nav(B+'/#/quality?tab=scores'); await sleep(2600);
r = await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');if(!tr)return 'no';tr.click();return 'ok'})()`);
await sleep(1300);
const dtext = await b.ev(`(()=>{const d=document.querySelector('.drawer');return d? d.innerText.replace(/\\n/g,' ').slice(0,240):'(none)'})()`);
chk('评分行 → 抽屉含理由与阈值', r==='ok' && /理由/.test(String(dtext)) && /\/ *\d/.test(String(dtext)), String(dtext).slice(0,120));


// A9 时间窗全局保持（顶栏唯一入口：选 7 天 → 换页面仍是 7 天）
await b.nav(B+'/#/llm/apps'); await sleep(2400);
await b.ev(`(()=>{const t=document.querySelector('.topbar .timerange');if(!t)return 0;t.click();return 1})()`);
await sleep(500);
await b.ev(`(()=>{const x=[...document.querySelectorAll('.timerange-menu .tr-chip')].find(i=>/过去 7 天/.test(i.innerText));x&&x.click();return 1})()`);
await sleep(1800);
const winText = async () => b.ev(`document.querySelector('.topbar .timerange')?.innerText.replace(/\\s+/g,' ').trim()||'(none)'`);
chk('顶栏时间窗切到过去 7 天', /7 天/.test(String(await winText())), await winText());
await b.nav(B+'/#/cost'); await sleep(2200);
chk('时间窗跨页面保持（成本页仍是过去 7 天）', /7 天/.test(String(await winText())), await winText());
await b.nav(B+'/#/llm/traces'); await sleep(2200);
chk('时间窗跨页面保持（LLM 链路仍是过去 7 天）', /7 天/.test(String(await winText())), await winText());

// A10 LLM 链路打开瀑布后仍归属 AI 可观测
const tid = await b.ev(`fetch('/api/v1/apm/traces?from=24h&limit=1').then(r=>r.json()).then(j=>j.traces[0].trace_id)`);
await b.nav(B+'/#/llm/traces/'+tid); await sleep(2200);
const grpLLM = await b.ev(`([...document.querySelectorAll('.rail-group.active .rail-l1')].map(x=>x.textContent.trim())[0])||''`);
chk('LLM 链路 → 瀑布：菜单仍属 AI 可观测', /AI \u53ef\u89c2\u6d4b/.test(String(grpLLM)), String(grpLLM));
await b.nav(B+'/#/apm/traces/'+tid); await sleep(2000);
const grpAPM = await b.ev(`([...document.querySelectorAll('.rail-group.active .rail-l1')].map(x=>x.textContent.trim())[0])||''`);
chk('无 type 的详情：菜单归 APM', /APM/.test(String(grpAPM)), String(grpAPM));

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
