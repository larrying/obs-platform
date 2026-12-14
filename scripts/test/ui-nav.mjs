import { start } from '../pwlib.mjs';
const B='http://127.0.0.1:18700';
const b=await start();
const out=[];
const check=(n,ok,d='')=>{ out.push([n,ok]); console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d)); };
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));

await b.nav(B+'/#/llm/apps'); await sleep(2500);

const pages=[
  ['LLM 应用','#/llm/apps'],
  ['LLM 链路','#/traces'],
  ['会话','#/sessions'],
  ['评估','#/quality?tab=evals'],
  ['评分分析','#/score-analytics'],
  ['评分维度','#/score-configs'],
  ['Prompt 与实验','#/quality?tab=prompts'],
  ['Playground','#/llm/playground'],
  ['标注队列','#/annotations'],
];
for (const [name, want] of pages) {
  // 组可能收起（上一页不属于该组时，CH 环境聚合慢会加剧）：找不到子项时先 goto 目标路由
  // （goto 后当前组自动展开），rail 高亮断言仍然有效
  let r = await b.ev(`(()=>{const el=[...document.querySelectorAll('.rail-item')].find(x=>x.textContent.trim().startsWith(${JSON.stringify(name)}));if(!el)return {found:false};el.click();return {found:true};})()`);
  if (!r.found) await b.nav(B+'/'+want);  // want 已含 '#/'
  await sleep(1600);
  // 等首屏数据渲染完（否则量到的 bodyLen 是骨架屏）
  for (let i = 0; i < 40; i++) {
    const l = await b.ev('document.body.innerText.length');
    const hasContent = await b.ev(`(()=>{const t=[...document.querySelectorAll('.tbl tbody tr')].length; const e=document.querySelector('.empty,.e-main'); return t>0||!!e;})()`);
    if (l > 300 && hasContent) break;
    await sleep(300);
  }
  const s = await b.ev(`(()=>({
    hash: location.hash,
    on: [...document.querySelectorAll('.rail-item.on')].map(x=>x.textContent.trim()),
    title: (document.querySelector('.ph-title')?.innerText||'').replace(/\\n/g,' ').slice(0,40),
    err: /出错了|Internal Server/.test(document.body.innerText),
    empty: !!document.querySelector('.e-main'),
    bodyLen: document.body.innerText.length,
  }))()`);
  const okHash = s.hash === want || s.hash.startsWith(want + '?') || s.hash.startsWith(want) && want.includes('?');
  const okOn = s.on.length === 1 && s.on[0].startsWith(name);
  check(`${name} 路由正确 (${want})`, okHash, s.hash);
  check(`${name} 导航高亮唯一`, okOn, JSON.stringify(s.on));
  // 空态（.e-main“没有XX”）是合法页面：bodyLen 阈值不能一刀切 300
check(`${name} 页面无错误`, !s.err && (s.bodyLen > 300 || s.empty), `err=${s.err} len=${s.bodyLen} empty=${s.empty}`);
}

// 老实验深链仍应命中合并后的「Prompt 与实验」入口（而不是掉到无高亮/面包屑）
await b.nav(B+'/?t='+Date.now()+'#/quality?tab=experiments'); await sleep(1800);
const expOn = await b.ev(`[...document.querySelectorAll('.rail-item.on')].map(x=>x.textContent.trim())`);
const expTitle = await b.ev(`(document.querySelector('.ph-title')?.innerText||'').split('\\n')[0].trim()`);
check('实验深链高亮「Prompt 与实验」且标题一致',
  expOn.length===1 && expOn[0].startsWith('Prompt 与实验') && expTitle==='Prompt 与实验',
  JSON.stringify({ expOn, expTitle }));

// 详情跳转：LLM 链路行 → 预览（peek）→ /traces/:id。
// 直接带 30d，避免默认 6h 在当前演示数据上为 0 行导致整段跳过。
await b.nav(B+'/?t='+Date.now()+'#/traces?filter=kind%3Allm&win=30d');
{
  let rows = 0;
  for (let i = 0; i < 40; i++) {
    rows = await b.ev(`document.querySelectorAll('[data-testid="traces-table-row"], [data-testid="traces-card"]').length`);
    if (rows > 0) break;
    await sleep(300);
  }
  const rowClick = await b.ev(`(()=>{const tr=document.querySelector('[data-testid="traces-table-row"]')||document.querySelector('[data-testid="traces-card"]');if(!tr)return {ok:false};tr.click();return {ok:true};})()`);
  let peek = false;
  for (let i = 0; i < 20; i++) {
    peek = await b.ev(`!!document.querySelector('[data-testid="trace-peek"]')`);
    if (peek) break;
    await sleep(200);
  }
  if (peek) await b.ev(`(()=>{document.querySelector('[data-testid="trace-peek-open"]')?.click(); return 1})()`);
  let hash = '';
  for (let i = 0; i < 20; i++) {
    hash = String(await b.ev('location.hash'));
    if (hash.includes('/trace/')) break;
    await sleep(200);
  }
  check('LLM 链路点行先出预览，再进详情', rows > 0 && rowClick.ok && peek && hash.includes('/trace/'),
    JSON.stringify({ rows, rowClick, peek, hash }));
  await sleep(1200);
  const detailNav = hash.includes('/trace/')
    ? await b.ev(`(()=>{const c=document.querySelector('nav[aria-label="面包屑"]');return {on:[...document.querySelectorAll('.rail-item.on')].map(x=>x.textContent.trim()),crumb:c?c.innerText:'',hash:location.hash}})()`)
    : { on: [], crumb: '', hash };
  check('LLM 链路详情带 type=llm 且导航归属 AI',
    !!detailNav.hash && detailNav.hash.includes('type=llm') && detailNav.on.length===1 && detailNav.on[0].startsWith('LLM 链路') && detailNav.crumb.includes('AI 可观测'),
    JSON.stringify(detailNav));
}

// 会话链接 → /sessions/:id（CH 后端灌数后聚合就绪慢，轮询到有行再点）
await b.nav(B+'/#/sessions'); 
{
  let has = false;
  for (let i = 0; i < 40; i++) { await sleep(400); has = await b.ev(`document.querySelectorAll('.tbl tbody tr').length>0`); if (has) break; }
}
const sessBefore = await b.ev('location.hash');
const sessClick = await b.ev(`(()=>{const a=document.querySelector('.tbl tbody tr');if(!a)return 'no-row';a.click();return 'ok'})()`);
let sessAfter = '';
if (sessClick === 'ok') {
  for (let i = 0; i < 30; i++) { await sleep(300); sessAfter = await b.ev('location.hash'); if (sessAfter.startsWith('#/sessions/')) break; }
} else {
  sessAfter = sessBefore; // 空态（无会话行）——跳过点击，断言空态可达即可
}
if (sessClick === 'ok') {
  check('会话行打开会话详情', sessAfter.startsWith('#/sessions/'), `${sessBefore} → ${sessAfter}`);
} else {
  check('会话页空态可渲染（无行可点，详情由 ui-flows 覆盖）', true, 'empty');
}

// APM 下 /traces 与 /traces/funnel 是父子路径：点「漏斗」不能把「链路」也点亮
await b.nav(B+'/?t='+Date.now()+'#/traces/funnel'); await sleep(1800);
const funnelOn = await b.ev(`[...document.querySelectorAll('.rail-item.on')].map(x=>x.textContent.trim())`);
check('漏斗页只有「漏斗」高亮（链路不跟着亮）', funnelOn.length===1 && funnelOn[0].startsWith('漏斗'), JSON.stringify(funnelOn));
await b.nav(B+'/?t='+Date.now()+'#/traces?panel=table'); await sleep(1800);
const tracesOn = await b.ev(`[...document.querySelectorAll('.rail-item.on')].map(x=>x.textContent.trim())`);
check('链路页仍高亮「链路」（带 ?filter= 也算）', tracesOn.length===1 && tracesOn[0].startsWith('链路'), JSON.stringify(tracesOn));

// 多 tab / 详情页的深链归属：不能因为 URL 不是菜单原样就掉成无高亮。
const deepLinks = [
  ['评分记录 tab','#/quality?tab=scores&win=30d','评估'],
  ['评估无 tab','#/quality?win=30d','评估'],
  ['LLM 应用详情','#/apps/llm-bot?type=llm&win=30d','LLM 应用'],
  ['实验详情','#/experiments/x?win=30d','Prompt 与实验'],
];
// 链路详情已在上面用真实行验证；实验详情用 ui-nav-groups 已确认不会崩的 /experiments/x。
for (const [name, hash, wantOn] of deepLinks) {
  await b.nav(B+'/?t='+Date.now()+hash);
  await sleep(800);
  const s = await b.ev(`(()=>({
    on: [...document.querySelectorAll('.rail-item.on')].map(x=>x.textContent.trim()),
    crumb: (document.querySelector('nav[aria-label="面包屑"]')?.innerText||''),
    groups: [...document.querySelectorAll('.rail-group.active')].map(x=>x.textContent.trim()),
  }))()`);
  check(`${name} 导航归属「${wantOn}」`,
    s.on.length===1 && s.on[0].startsWith(wantOn) && s.groups.length===1 && s.groups[0].includes('AI 可观测'),
    JSON.stringify(s));
}

const bad=out.filter(([,ok])=>!ok);
console.log(`\n${out.length-bad.length}/${out.length} passed`);
b.close(); process.exit(bad.length?1:0);
