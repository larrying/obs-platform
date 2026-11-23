import { start } from './pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};
const click=(tpl)=>b.ev(`(()=>{const el=[...document.querySelectorAll('button,a')].find(x=>x.textContent.trim().includes(${JSON.stringify(tpl)}));if(!el)return 'no';el.click();return 'ok'})()`);

// A1 LLM 应用（清单）→ 链路；服务（APM）→ 服务详情 → 返回
await b.nav(B+'/#/llm/apps'); await sleep(2600);
let r = await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');if(!tr)return 'no';tr.click();return 'ok'})()`);
await sleep(2000);
let h = await b.ev('location.hash');
chk('应用行 → 该应用的 LLM 链路（ml_app 过滤）', r==='ok' && /^#\/llm\/traces\?query=ml_app%3A|^#\/llm\/traces\?query=ml_app:/.test(h), h);
await b.nav(B+'/#/apps'); await sleep(2400);
r = await b.ev(`(()=>{const a=document.querySelector('.tbl tbody tr a');if(!a)return 'no';a.click();return 'ok'})()`);
await sleep(1800);
h = await b.ev('location.hash');
chk('服务名 → 服务详情', r==='ok' && /^#\/apps\//.test(h), h);
await click('返回列表'); await sleep(1200);
// LLM 服务的详情是从 /apps?type=llm 进来的，返回时回到 LLM 应用清单（旧入口已重定向）
chk('服务详情「返回列表」回到对应列表', /#\/(apps|llm\/apps)$/.test(String(await b.ev('location.hash'))), await b.ev('location.hash'));

// A2 LLM 链路：行抽屉（先做，避免分组状态污染）+ 分组（统一 seg）
await b.nav(B+'/?'+Date.now()+'#/llm/traces'); await sleep(2800);
const poll=async(fn,ms=15000)=>{const t0=Date.now();while(Date.now()-t0<ms){if(await fn())return true;await sleep(400);}return false;};
await poll(async()=> (await b.ev(`document.querySelectorAll('.tbl tbody tr').length`))>0);
r = await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');if(!tr)return 'no-row';tr.click();return 'ok'})()`);
await sleep(1300);
const drawer = await b.ev(`!!document.querySelector('.drawer')`);
chk('LLM 链路点行打开抽屉（含瀑布入口）', r==='ok' && drawer===true, `row=${r} drawer=${drawer}`);
await b.ev(`(()=>{const btn=[...document.querySelectorAll('.drawer button')].find(x=>/打开瀑布/.test(x.textContent));btn&&btn.click();return 1})()`);
await sleep(1600);
const th = await b.ev('location.hash');
chk('抽屉可进入链路详情', String(th).startsWith('#/trace/'), th);

await b.nav(B+'/?'+Date.now()+'#/llm/traces?query=kind%3Allm'); await sleep(2800);
r = await b.ev(`(()=>{const seg=[...document.querySelectorAll('.seg')].find(x=>[...x.querySelectorAll('button')].some(y=>y.textContent.trim()==='model'));return seg?'found':'no-group-ui'})()`);
chk('LLM 链路有分组入口', r==='found', r);
await b.ev(`(()=>{const seg=[...document.querySelectorAll('.seg')].find(x=>[...x.querySelectorAll('button')].some(y=>y.textContent.trim()==='model'));
  if(!seg)return 0;const btn=[...seg.querySelectorAll('button')].find(y=>y.textContent.trim()==='model');btn.click();return 1})()`);
await sleep(2200);
const gh = await b.ev('location.hash');
chk('分组就地渲染并写进 URL', String(gh).includes('group=model'), gh);
const grouped = await b.ev(`document.querySelectorAll('.grouptbl table tbody tr').length`);
chk('分组表有数据行', grouped > 0, String(grouped));

// A3 会话 → 详情 → 轮次 → 返回
await b.nav(B+'/#/sessions'); await sleep(2200);
r = await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');if(!tr)return 'no';tr.click();return 'ok'})()`);
await sleep(1800);
h = await b.ev('location.hash');
chk('会话行 → 会话详情', r==='ok' && h.startsWith('#/sessions/'), h);
const back2 = await click('返回列表');
await sleep(1200);
chk('会话详情「返回列表」', (await b.ev('location.hash')).startsWith('#/sessions'), await b.ev('location.hash'));

// A4 话题 → 展开 → 抽屉 → 链路
await b.nav(B+'/#/patterns'); await sleep(2400);
await b.ev(`(()=>{const r=document.querySelector('.tree-row.parent');r&&r.click();return 1})()`);
await sleep(900);
const nlink = await b.ev(`document.querySelectorAll('.drawer a.link').length`);
chk('话题抽屉列出可点链路', nlink>0, nlink);
await b.ev(`(()=>{const a=document.querySelector('.drawer a.link');a&&a.click();return 1})()`);
await sleep(1600);
chk('话题 → 链路详情', (await b.ev('location.hash')).startsWith('#/trace/'), await b.ev('location.hash'));

// A5 评估 → 评分记录 → 抽屉（理由/阈值/归因）
await b.nav(B+'/#/quality?tab=scores'); await sleep(2600);
r = await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');if(!tr)return 'no';tr.click();return 'ok'})()`);
await sleep(1300);
const dtext = await b.ev(`(()=>{const d=document.querySelector('.drawer');return d? d.innerText.replace(/\\n/g,' ').slice(0,240):'(none)'})()`);
chk('评分行 → 抽屉含理由与阈值', r==='ok' && /理由/.test(String(dtext)) && /\/ *\d/.test(String(dtext)), String(dtext).slice(0,120));


// A9 时间窗全局保持（LLM 应用选 7 天 → 换菜单仍是 7 天）
await b.nav(B+'/#/llm/apps'); await sleep(2400);
await b.ev(`(()=>{const x=[...document.querySelectorAll('.seg button')].find(t=>t.textContent.includes('过去 7 天'));x&&x.click();return 1})()`);
await sleep(1500);
await b.nav(B+'/#/cost'); await sleep(2200);
const costWin = await b.ev(`(()=>{const segs=[...document.querySelectorAll('.seg')];
  for(const s of segs){const on=[...s.querySelectorAll('button.on')].map(t=>t.textContent.trim());
    if(on.some(t=>/过去|自定义/.test(t))) return on.join('|');} return '(none)'})()`);
chk('时间窗跨页面保持（成本页仍是过去 7 天）', /过去 7 天/.test(String(costWin)), String(costWin));
await b.nav(B+'/#/llm/traces'); await sleep(2200);
const trWin = await b.ev(`(()=>{const segs=[...document.querySelectorAll('.seg')];
  for(const s of segs){const on=[...s.querySelectorAll('button.on')].map(t=>t.textContent.trim());
    if(on.some(t=>/过去|自定义/.test(t))) return on.join('|');} return '(none)'})()`);
chk('时间窗跨页面保持（LLM 链路仍是过去 7 天）', /过去 7 天/.test(String(trWin)), String(trWin));

// A10 LLM 链路打开瀑布后仍归属 AI 可观测
const tid = await b.ev(`fetch('/api/v1/traces?from=24h&limit=1').then(r=>r.json()).then(j=>j.traces[0].trace_id)`);
await b.nav(B+'/#/trace/'+tid+'?type=llm'); await sleep(2200);
const grpLLM = await b.ev(`([...document.querySelectorAll('.rail-group.active .rail-l1')].map(x=>x.textContent.trim())[0])||''`);
chk('LLM 链路 → 瀑布：菜单仍属 AI 可观测', /AI \u53ef\u89c2\u6d4b/.test(String(grpLLM)), String(grpLLM));
await b.nav(B+'/#/trace/'+tid); await sleep(2000);
const grpAPM = await b.ev(`([...document.querySelectorAll('.rail-group.active .rail-l1')].map(x=>x.textContent.trim())[0])||''`);
chk('无 type 的详情：菜单归 APM', /APM/.test(String(grpAPM)), String(grpAPM));

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
