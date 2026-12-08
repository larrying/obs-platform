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
const SYSID=(await api('/systems')).systems.find(x=>x.name==='S支付平台')?.id || '';
const SYS=SYSID;
// localStorage 必须写到目标 origin 上：先打开页面再写，否则写到 about:blank
await b.nav(B+'/#/'); await sleep(1500);
await b.ev(`localStorage.setItem('obs:system', ${JSON.stringify(SYSID)})`);
const ov=(await api('/overview?from=6h&system='+encodeURIComponent(SYS))).overview;
// 1) 概览
await b.nav(B+'/#/?system='+encodeURIComponent(SYS));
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

// 2) LLM 链路
await b.nav(B+'/#/llm/traces'); await sleep(2500);
// 顶部 5 个 KPI 卡片已压成一行统计（省 83px 给列表），断言读这行
const kstr=String(await b.ev(`document.querySelector('.llm-stats')?.innerText.replace(/\\s+/g,' ')||''`));
chk('LLM 链路统计条 条数 = 12（当前系统）', /^12 条/.test(kstr), kstr);
chk('LLM 链路统计条 Token = 1800', kstr.includes('1800 Token'), kstr);
chk('LLM 链路统计条 成本与接口一致', kstr.includes('$'+ov.cost_usd.toFixed(4)), `api=${ov.cost_usd} kpi=${kstr}`);
const rows=await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
chk('LLM 链路列表 12 行', rows===12, rows);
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
chk('LLM 应用清单只显示当前系统的 1 个应用', appTxt.includes('1 个应用') || appTxt.includes('1 个 LLM 应用'), appTxt.slice(0,80));
chk('应用 llm-bot 请求 12 / 错误率 16.67%', /llm-bot[\s\S]{0,120}12[\s\S]{0,20}16\.67%/.test(appTxt), '');

chk('应用 p95 精确 2.10s', appTxt.includes('2.10s'), appTxt.match(/\d\.\d\ds/g));

// 4) 会话
await b.nav(B+'/#/sessions'); await sleep(2000);
const sessTxt=await text();
chk('会话 3 个（当前系统的会话，系统作用域已生效）', sessTxt.includes('3 个会话'), sessTxt.slice(0,80));
const turns = await b.ev(`[...document.querySelectorAll('.tbl tbody tr')].map(tr=>tr.children[3]?.textContent.trim())`);
// 进入会话详情，验证「对话视图」真的渲染问答（此前 preview 恒空 → 该开关是死功能）
await b.ev(`(()=>{document.querySelector('.tbl tbody tr')?.click();})()`); await sleep(2200);
const conv = await b.ev(`(()=>{const t=document.body.innerText; return {q:(t.match(/问 /g)||[]).length, a:(t.match(/答 /g)||[]).length}})()`);
chk('会话对话视图显示问答（Langfuse transcript 等价）', conv.q>=3 && conv.a>=3, JSON.stringify(conv));
await b.nav(B+'/#/sessions'); await sleep(1500);
chk('会话表 轮次列全为 4', (turns||[]).length===3 && turns.every(v=>v==='4'), JSON.stringify(turns));
const sessCost = await b.ev(`[...document.querySelectorAll('.tbl tbody tr')].map(tr=>tr.children[6]?.textContent.trim())`);
chk('会话表 成本非 0', (sessCost||[]).every(v=>v && v!=='$0.0000'), JSON.stringify(sessCost));

// 5) 话题
await b.nav(B+'/#/patterns'); await sleep(2200);
const patTxt=await text();
chk('话题 1 个 · 12 个 span（当前系统）', patTxt.includes('1 个话题') && /1[0-9] 个 span|12 个 span/.test(patTxt), patTxt.slice(0,120));
chk('话题未分类 0%', patTxt.includes('0.0%'), '');

// 6) 评估
await b.nav(B+'/#/quality?tab=evals'); await sleep(2500);
const qTxt=await text();
// 与接口对齐（库里可能有多批数据，不写死 120）
const scApi=(await api('/evaluations/scores?from=6h&limit=1&system='+encodeURIComponent(SYS)));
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
