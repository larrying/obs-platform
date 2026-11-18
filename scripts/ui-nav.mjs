import { start } from '/tmp/pwlib.mjs';
const B='http://127.0.0.1:18700';
const b=await start();
const out=[];
const check=(n,ok,d='')=>{ out.push([n,ok]); console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d)); };
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));

await b.nav(B+'/#/apps?type=llm'); await sleep(2500);

const pages=[
  ['LLM 应用','#/apps?type=llm'],
  ['LLM 链路','#/llm/traces'],
  ['会话','#/sessions'],
  ['话题聚类','#/patterns'],
  ['评估','#/quality?tab=evals'],
  ['Prompt 管理','#/quality?tab=prompts'],
  ['实验','#/quality?tab=experiments'],
  ['标注队列','#/annotations'],
  ['Agent 概览','#/agent'],
];
for (const [name, want] of pages) {
  const r = await b.ev(`(()=>{const el=[...document.querySelectorAll('.rail-item')].find(x=>x.textContent.trim().startsWith(${JSON.stringify(name)}));if(!el)return {found:false};el.click();return {found:true};})()`);
  await sleep(1600);
  // 等首屏数据渲染完（否则量到的 bodyLen 是骨架屏）
  for (let i = 0; i < 20; i++) {
    const l = await b.ev('document.body.innerText.length');
    if (l > 300 || (await b.ev('document.querySelector(".skeleton, .skel") ? 0 : 1'))) break;
    await sleep(300);
  }
  const s = await b.ev(`(()=>({
    hash: location.hash,
    on: [...document.querySelectorAll('.rail-item.on')].map(x=>x.textContent.trim()),
    title: (document.querySelector('.ph-title')?.innerText||'').replace(/\\n/g,' ').slice(0,40),
    err: /出错了|加载失败|Internal Server/.test(document.body.innerText),
    bodyLen: document.body.innerText.length,
  }))()`);
  const okHash = s.hash === want || s.hash.startsWith(want + '?') || s.hash.startsWith(want) && want.includes('?');
  const okOn = s.on.length === 1 && s.on[0].startsWith(name);
  check(`${name} 路由正确 (${want})`, okHash, s.hash);
  check(`${name} 导航高亮唯一`, okOn, JSON.stringify(s.on));
  check(`${name} 页面无错误`, !s.err && s.bodyLen > 300, `err=${s.err} len=${s.bodyLen}`);
}

// 详情跳转：LLM 链路行 → /traces/:id
await b.ev(`(()=>{const el=[...document.querySelectorAll('.rail-item')].find(x=>x.textContent.trim().startsWith('LLM 链路'));el.click();})()`);
await sleep(2000);
const rowClick = await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');if(!tr)return {ok:false};tr.click();return {ok:true};})()`);
await sleep(1500);
const afterRow = await b.ev(`(()=>({hash: location.hash, has: !!document.querySelector('.drawer, .wf')}))()`);
check('LLM 链路点行有反应', rowClick.ok && (afterRow.has || afterRow.hash.includes('/trace')), JSON.stringify(afterRow));

// 会话链接 → /sessions/:id
await b.nav(B+'/#/sessions'); await sleep(1800);
const sessBefore = await b.ev('location.hash');
const sessClick = await b.ev(`(()=>{const a=document.querySelector('.tbl tbody tr');if(!a)return 'no-row';a.click();return 'ok'})()`);
await sleep(1500);
const sessAfter = await b.ev('location.hash');
check('会话行打开会话详情', sessAfter !== sessBefore && sessAfter.startsWith('#/sessions/'), `${sessBefore} → ${sessAfter}`);

// 话题 → 抽屉 → 点 trace 进详情
await b.nav(B+'/#/patterns'); await sleep(2600);
await b.ev(`(()=>{const r=document.querySelector('.tree-row.parent');r&&r.click();return 1})()`);
await sleep(1200);
const patLinks = await b.ev(`document.querySelectorAll('.drawer a.link').length`);
await b.ev(`(()=>{const a=document.querySelector('.drawer a.link');a&&a.click();return 1})()`);
await sleep(1600);
const patHash = await b.ev('location.hash');
check('话题抽屉里的链路可直达详情', patLinks>0 && patHash.startsWith('#/trace/'), `links=${patLinks} hash=${patHash}`);

const bad=out.filter(([,ok])=>!ok);
console.log(`\n${out.length-bad.length}/${out.length} passed`);
b.close(); process.exit(bad.length?1:0);
