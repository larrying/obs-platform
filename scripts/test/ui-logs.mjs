import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};

// 日志 + APM 交互回归：分组下钻、URL 状态、服务四件套、窗口对比、地图口径

await b.nav(B+'/#/logs'); await sleep(2400);
await b.ev(`(()=>{const t=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='模式');t&&t.click();return 1})()`);
await sleep(1200);
const before=await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
await b.ev(`(()=>{const t=[...document.querySelectorAll('.card-title')].find(x=>x.textContent.includes('按模式分组'));const card=t?.closest('.card');const tr=card?.querySelector('.tbl tbody tr');if(!tr)return 0;tr.click();return 1})()`);
await sleep(1200);
const after=await b.ev(`(()=>({hash:location.hash, rows:document.querySelectorAll('.tbl tbody tr').length, chip:document.body.innerText.includes('清除分组过滤')}))()`);
chk('日志分组点行会收窄（URL 带 pattern）', /pattern=/.test(after.hash) && after.rows>0, `${before} → ${JSON.stringify(after)}`);

// 日志：模式页下钻非空
await b.nav(B+'/#/logs/patterns'); await sleep(2200);
const pats=await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');tr&&tr.click();return 1})()`);
await sleep(1800);
const drill=await b.ev(`(()=>({hash:location.hash, rows:document.querySelectorAll('.tbl tbody tr').length, empty:document.body.innerText.includes('没有匹配的日志')}))()`);
chk('模式 → 日志探索有结果（非空表）', drill.rows>0 && drill.empty===false, `模式 ${pats} 条 → ${JSON.stringify(drill)}`);

// 日志：筛选进 URL（刷新不丢）
await b.nav(B+'/#/logs?q=timeout&group=fields'); await sleep(2000);
const kept=await b.ev(`(()=>({q:document.querySelector('.qbox input')?.value, hash:location.hash}))()`);
chk('日志筛选从 URL 还原', kept.q==='timeout', JSON.stringify(kept));

// APM：服务详情有日志 tab
await b.nav(B+'/#/apps/cs-agent?type=standard'); await sleep(2200);
const tabs=await b.ev(`[...document.querySelectorAll('button.tab')].map(x=>x.textContent)`);
chk('服务详情四件套含「日志」tab', (tabs||[]).some(t=>String(t).startsWith('日志')), JSON.stringify(tabs));

// APM：错误追踪有窗口对比入口
await b.nav(B+'/#/problems'); await sleep(2000);
const cmp=await b.ev(`[...document.querySelectorAll('button')].some(x=>x.textContent.includes('窗口对比'))`);
chk('错误追踪有「窗口对比」入口', cmp===true, '');

// APM：服务地图边数与标题一致
await b.nav(B+'/#/topology'); await sleep(2200);
const tp=await b.ev(`(()=>{const t=document.querySelector('.ph-title')?.innerText||'';const m=t.match(/(\\d+) 条调用/);const foot=document.body.innerText.match(/(\\d+) 条边/);return {title:m?m[1]:null, foot:foot?foot[1]:null}})()`);
chk('服务地图标题边数 = 过滤行边数', tp.title && tp.foot && tp.title===tp.foot, JSON.stringify(tp));

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
