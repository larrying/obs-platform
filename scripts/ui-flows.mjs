import { start } from '/tmp/pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};
const click=(tpl)=>b.ev(`(()=>{const el=[...document.querySelectorAll('button,a')].find(x=>x.textContent.trim().includes(${JSON.stringify(tpl)}));if(!el)return 'no';el.click();return 'ok'})()`);

// A1 LLM 应用 → 应用详情 → 链路 → 返回
await b.nav(B+'/#/apps?type=llm'); await sleep(2400);
let r = await b.ev(`(()=>{const a=document.querySelector('.tbl tbody tr a');if(!a)return 'no';a.click();return 'ok'})()`);
await sleep(2000);
let h = await b.ev('location.hash');
chk('应用名 → 应用详情（带 type）', r==='ok' && /^#\/apps\/.+\?type=llm/.test(h), h);
const svcBack = await click('返回列表');
await sleep(1200);
chk('应用详情「返回列表」回到 LLM 应用', (await b.ev('location.hash')).includes('apps?type=llm'), await b.ev('location.hash'));

// A2 LLM 链路：分组 + 运行 + 行详情 + 会话跳转
await b.nav(B+'/#/llm/traces'); await sleep(2400);
r = await b.ev(`(()=>{const s=[...document.querySelectorAll('select')].find(x=>[...x.options].some(o=>/按模型/.test(o.textContent)));return s?'found':'no-group-ui'})()`);
chk('LLM 链路有「按维度分组」入口', r==='found', r);
// 分组跳转
await b.ev(`(()=>{const s=[...document.querySelectorAll('select')].find(x=>[...x.options].some(o=>/按模型/.test(o.textContent)));
  if(!s)return 0; const set=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set; set.call(s,'model'); s.dispatchEvent(new Event('change',{bubbles:true})); return 1})()`);
await sleep(2200);
const gh = await b.ev('location.hash');
// 分组改为就地渲染：留在 LLM 链路页，只是 URL 带上 group，方便分享
chk('分组就地渲染并写进 URL', /#\/llm\/traces.*group=model/.test(gh), gh);
const grouped = await b.ev(`(()=>{const t=[...document.querySelectorAll('.card-title')].find(x=>x.textContent.includes('分组'));if(!t)return -1;return t.closest('.card')?.querySelectorAll('.tbl tbody tr').length||0})()`);
chk('分组表有数据行', grouped > 0, String(grouped));
// 行 → 详情
await b.nav(B+'/#/llm/traces'); await sleep(2200);
// 只在「LLM 调用」表里点：页面上还有分组表，不能点到别的表的第一行
// 页面每 10s 自动刷新，行会被替换：点一次没跳成就再点（最多 3 次）
let th='';
for (let i=0;i<3;i++) {
  r = await b.ev(`(()=>{const t=[...document.querySelectorAll('.card-title')].find(x=>x.textContent.includes('LLM 调用'));const card=t?.closest('.card');const tr=card?.querySelector('.tbl tbody tr');if(!tr)return 'no-row';tr.click();return 'ok'})()`);
  await sleep(1500);
  th = await b.ev('location.hash');
  if (String(th).startsWith('#/trace/')) break;
}
chk('LLM 链路点行进入链路详情', r==='ok' && th.startsWith('#/trace/') && th.includes('type=llm'), th);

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

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
