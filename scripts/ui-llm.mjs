import { start } from './pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const res=[];
const poll=async(fn,ms=15000,step=400)=>{const t0=Date.now();while(Date.now()-t0<ms){if(await fn())return true;await sleep(step);}return false;};
const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const api=async(p)=>{const r=await fetch(B+'/api/v1'+p);return await r.json();};
const text=()=>b.ev('document.body.innerText');

const ov=(await api('/overview?from=6h')).overview;
// 1) 概览
await b.nav(B+'/#/'); await sleep(2500);
let t=await text();
chk('概览 链路数 20', /\b20\b/.test(t) && t.includes('链路'), t.slice(0,80));
chk('概览 错误率 15%', t.includes('15.0%')||t.includes('15%'), '');
chk('概览 p95 = ' + ov.p95 + 'ms', t.includes((ov.p95/1000).toFixed(2)+'s')||t.includes(ov.p95+'ms'), '');

// 2) LLM 链路
await b.nav(B+'/#/llm/traces'); await sleep(2500);
const kpi=await b.ev(`[...document.querySelectorAll('.kpi')].map(k=>k.innerText.replace(/\\n/g,' '))`);
const kstr=(kpi||[]).join(' | ');
chk('LLM 链路 KPI 调用 = 20', /调用\s*20\b/.test(kstr) || kstr.includes('调用 20'), kstr);
chk('LLM 链路 KPI Token = 3000', kstr.includes('3000'), kstr);
chk('LLM 链路 KPI 成本与接口一致', kstr.includes('$'+ov.cost_usd.toFixed(4)), `api=${ov.cost_usd} kpi=${kstr}`);
const rows=await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
chk('LLM 链路列表 20 行', rows===20, rows);
const sessLink=await b.ev(`(()=>{const a=document.querySelector('.tbl tbody tr a, .tbl tbody tr .link');return a? a.textContent.trim():''})()`);
chk('LLM 链路行内会话可点', !!sessLink, sessLink);

// 点行 → 抽屉
await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');tr&&tr.click();return 1})()`);
await sleep(1200);
const drawer=await b.ev(`!!document.querySelector('.drawer') || !!document.querySelector('.wf') || location.hash.includes('/trace')`);
chk('LLM 链路点行打开详情/瀑布', drawer===true, '');
await b.ev(`(()=>{const b=document.querySelector('.drawer-head button');b&&b.click();return 1})()`);
await b.ev(`location.hash='#/llm/traces'`); await sleep(1500);

// 3) 应用
await b.nav(B+'/#/llm/apps'); await sleep(2500);
const appTxt=await text();
chk('LLM 应用清单显示 2 个应用', appTxt.includes('2 个应用') || appTxt.includes('2 个 LLM 应用'), appTxt.slice(0,80));
chk('应用 llm-bot 请求 12 / 错误率 16.67%', /llm-bot[\s\S]{0,120}12[\s\S]{0,20}16\.67%/.test(appTxt), '');
chk('应用 search-bot 请求 8 / 错误率 12.50%', /search-bot[\s\S]{0,120}\b8\b[\s\S]{0,20}12\.50%/.test(appTxt), '');
chk('应用 p95 精确 2.10s / 2.90s', appTxt.includes('2.10s') && appTxt.includes('2.90s'), appTxt.match(/\d\.\d\ds/g));

// 4) 会话
await b.nav(B+'/#/sessions'); await sleep(2000);
const sessTxt=await text();
chk('会话 5 个', sessTxt.includes('5 个会话'), '');
const turns = await b.ev(`[...document.querySelectorAll('.tbl tbody tr')].map(tr=>tr.children[3]?.textContent.trim())`);
chk('会话表 轮次列全为 4', (turns||[]).length===5 && turns.every(v=>v==='4'), JSON.stringify(turns));
const sessCost = await b.ev(`[...document.querySelectorAll('.tbl tbody tr')].map(tr=>tr.children[6]?.textContent.trim())`);
chk('会话表 成本非 0', (sessCost||[]).every(v=>v && v!=='$0.0000'), JSON.stringify(sessCost));

// 5) 话题
await b.nav(B+'/#/patterns'); await sleep(2200);
const patTxt=await text();
chk('话题 1 个 · 20 个 span', patTxt.includes('1 个话题') && patTxt.includes('20 个 span'), '');
chk('话题未分类 0%', patTxt.includes('0.0%'), '');

// 6) 评估
await b.nav(B+'/#/quality?tab=evals'); await sleep(2500);
const qTxt=await text();
// 与接口对齐（库里可能有多批数据，不写死 120）
const scApi=(await api('/evaluations/scores?from=6h&limit=1'));
chk('评估条数与接口一致', qTxt.includes(`${scApi.total} 条评分`), `ui=${qTxt.match(/\d+ 条评分/g)?.join()} api=${scApi.total}`);

// 7) Agent 维度由统一 TraceExplorer 的分组视图承担（不再有独立页面）
await b.nav(B+'/#/llm/traces'); await sleep(2600);
await poll(async () => (await b.ev(`document.querySelectorAll('.tbl tbody tr').length`)) > 0, 15000);
const gsel = await b.ev(`(()=>{const seg=[...document.querySelectorAll('.seg')].find(x=>[...x.querySelectorAll('button')].some(y=>y.textContent.trim()==='agent'));
  if(!seg)return 'none';const btn=[...seg.querySelectorAll('button')].find(y=>y.textContent.trim()==='agent');btn.click();return 'ok'})()`);
await sleep(1800);
const ginfo = await b.ev(`(()=>({hash:location.hash,
  rows: document.querySelectorAll('.grouptbl table tbody tr').length,
  head: [...document.querySelectorAll('.grouptbl table thead th')].map(x=>x.innerText.trim())}))()`);
chk('LLM 链路可按 Agent 分组（承接原 Agent 概览）', gsel==='ok' && /group=agent/.test(ginfo.hash) && ginfo.rows>0, JSON.stringify(ginfo).slice(0,160));
chk('分组表含错误率列（谁最差一眼可见）', (ginfo.head||[]).some(h=>/ERR|错误率/.test(h)), JSON.stringify(ginfo.head));

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
