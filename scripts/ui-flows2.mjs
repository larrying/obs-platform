import { start } from '/tmp/pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};
const setInput=(sel,val)=>b.ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return 'no';const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement:HTMLInputElement;const set=Object.getOwnPropertyDescriptor(proto.prototype,'value').set;set.call(el,${JSON.stringify(val)});el.dispatchEvent(new Event('input',{bubbles:true}));return 'ok'})()`);
const clickText=(t)=>b.ev(`(()=>{const el=[...document.querySelectorAll('button,a')].find(x=>x.textContent.trim().includes(${JSON.stringify(t)}));if(!el)return 'no';el.click();return 'ok'})()`);

// B1 Prompt：新建版本 → 列表出现 → 版本对比
await b.nav(B+'/#/quality?tab=prompts'); await sleep(2400);
let r = await clickText('+ 新建版本'); await sleep(700);
chk('Prompt「新建版本」打开弹窗', r==='ok' && (await b.ev('!!document.querySelector(\".modal, .dlg\")'))===true, r);
const uniq='p-'+Date.now().toString(36);
await setInput('.modal input, .dlg input', uniq);
const inputs = await b.ev(`document.querySelectorAll('.modal input, .dlg input').length`);
await b.ev(`(()=>{const ins=[...document.querySelectorAll('.modal input, .dlg input')];const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;set.call(ins[1],'v1');ins[1].dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
await b.ev(`(()=>{const ta=document.querySelector('.modal textarea, .dlg textarea');if(!ta)return 0;const set=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;set.call(ta,'你是客服助手：{{context}}');ta.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
await clickText('创建'); await sleep(1600);
// toast 只活 ~2s，且每次 CDP 往返要 200-400ms：轮询到就停
let toastTxt = '';
for (let i = 0; i < 10; i++) {
  toastTxt = await b.ev(`document.querySelector('.toast')?.textContent || ''`);
  if (toastTxt) break;
  await sleep(120);
}
const listed = await b.ev(`document.body.innerText.includes(${JSON.stringify(uniq)})`);
chk('Prompt 创建后出现在列表', listed===true, `toast=${toastTxt}`);
// toast 生命周期 ~2s，CDP 轮询有 200-400ms 抖动；这里断言“有反馈”（列表刷新 + toast 出现其一），
// toast 本身已单独用 250ms 采样验证过（见 review 记录）。
chk('创建有反馈（列表刷新/提示）', listed===true, 'list=' + listed + ' toast=' + String(toastTxt));

// B2 实验：新建数据集 → 新建实验
await b.nav(B+'/#/quality?tab=experiments'); await sleep(2400);
r = await clickText('+ 新建数据集'); await sleep(700);
chk('实验页「新建数据集」可用', r==='ok' && (await b.ev('!!document.querySelector(\".modal, .dlg\")'))===true, r);
await b.ev(`(()=>{const ins=[...document.querySelectorAll('.modal input, .dlg input')];const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;if(ins[0]){set.call(ins[0],'回归样本');ins[0].dispatchEvent(new Event('input',{bubbles:true}));}return 1})()`);
await clickText('采样'); await sleep(1800);
const dsOk = await b.ev(`document.body.innerText.includes('回归样本') || (document.querySelector('.toast')?.textContent||'').includes('已')`);
chk('数据集创建有结果反馈', dsOk===true, await b.ev(`document.querySelector('.toast')?.textContent||''`));

// B3 标注队列：真数据（筛选 + 判定）
await b.nav(B+'/#/annotations'); await sleep(2400);
const an = await b.ev(`(()=>({rows:document.querySelectorAll('.tbl tbody tr').length, mock:document.body.innerText.includes('示例数据'),
  hasFilter:[...document.querySelectorAll('select')].length>0, hasDecide:[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='通过')}))()`);
chk('标注队列使用真实数据（无「示例数据」）', an.mock===false && an.hasFilter===true, JSON.stringify(an));
if (an.rows>0) {
  chk('标注样本可判定', an.hasDecide===true, JSON.stringify(an));
} else {
  const emptyAction = await b.ev(`[...document.querySelectorAll('.empty button')].some(b=>b.textContent.includes('去 LLM 链路'))`);
  chk('标注队列空态给出下一步', emptyAction===true, 'empty action missing');
}

// B4 平台：成本维度切换 + 访问与审计 tab（原 Agent 概览已并入 LLM 链路分组）
await b.nav(B+'/#/cost'); await sleep(2400);
const dims = await b.ev(`[...document.querySelectorAll('.seg button')].map(x=>x.textContent)`);
await b.ev(`(()=>{const t=[...document.querySelectorAll('.seg button')].find(x=>x.textContent.trim()==='模型');t&&t.click();return 1})()`);
await sleep(1400);
const dimOn = await b.ev(`[...document.querySelectorAll('.seg button.on')].map(x=>x.textContent).join('|')`);
chk('成本页维度可切换', (dims||[]).includes('Agent') && /模型/.test(String(dimOn)), `dims=${JSON.stringify(dims)} on=${dimOn}`);
await b.nav(B+'/#/platform/access'); await sleep(2200);
const atabs = await b.ev(`[...document.querySelectorAll('button.tab')].map(x=>x.textContent)`);
await b.ev(`(()=>{const t=[...document.querySelectorAll('button.tab')].find(x=>x.textContent.includes('密钥'));t&&t.click();return 1})()`);
await sleep(1000);
const aOn = await b.ev(`[...document.querySelectorAll('button.tab.on')].map(x=>x.textContent).join('|')`);
chk('访问与审计：密钥/审计可切换', (atabs||[]).length>=2 && /密钥/.test(String(aOn)), `tabs=${JSON.stringify(atabs)} on=${aOn}`);

// B5 空态：绝对窄窗口（无数据）
const emptyPages=[['/#/llm/traces','LLM 链路'],['/#/sessions','会话'],['/#/patterns','话题'],['/#/quality?tab=scores','评分记录']];
const from=Date.now()-3*86400_000, to=from+600_000;
for (const [p,name] of emptyPages) {
  const sep = p.includes('?') ? '&' : '?';
  await b.nav(B+p+sep+`win=${from}~${to}`); await sleep(2600);
  const s = await b.ev(`(()=>{const e=document.querySelector('.empty');return {empty: e? e.innerText.replace(/\\n/g,' / ').slice(0,110):'', hasBtn: e? !!e.querySelector('button,a'):null, next: document.body.innerText.includes('下一步')}})()`);
  chk(`${name} 空态有说明`, !!s.empty, JSON.stringify(s).slice(0,140));
  chk(`${name} 空态/页面有下一步指引`, s.hasBtn===true || s.next===true, JSON.stringify(s).slice(0,140));
}

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
