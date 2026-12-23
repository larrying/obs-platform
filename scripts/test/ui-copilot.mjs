// AI 助手体验回归：上下文 / 空态建议 / 分析步骤 / 引用跳转 / 跟随提问 / Esc 收起
import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};
const openPanel=async()=>{ await b.ev(`(()=>{const x=[...document.querySelectorAll('button')].find(b=>b.textContent.includes('AI 助手'));x&&x.click();return 1})()`); await sleep(600); };

// 1) 错误追踪：上下文 + 页面相关建议 + 快捷动作
await b.nav(B+'/?'+Date.now()+'#/apm/exceptions'); await sleep(2300); await openPanel();
const p1=await b.ev(`(()=>({ctx:document.querySelector('.cp2-ctx')?.innerText.replace(/\\n/g,' '),
  sug:[...document.querySelectorAll('.cp2-sug-t')].map(x=>x.textContent),
  act:[...document.querySelectorAll('.cp2-action')].map(x=>x.textContent.replace('→','').trim()),
  hint:!!document.querySelector('.cp2-hint')}))()`);
chk('错误追踪页上下文正确', /错误追踪/.test(String(p1.ctx)), JSON.stringify(p1.ctx));
chk('空态建议与当前页面相关', (p1.sug||[]).some(s=>/问题|根因|影响/.test(s)), JSON.stringify(p1.sug));
chk('有「从这里去」快捷动作', (p1.act||[]).length>0, JSON.stringify(p1.act));

// 2) 提问 → 步骤 / 回答 / 跟随
await b.ev(`(()=>{document.querySelector('.cp2-sug')?.click();return 1})()`);
// 真模型（deepseek-v4.1-flash）要 5–20s，固定 2.6s 会把「还在生成」判成空回答
for (let i = 0; i < 30; i++) {
  const ok = await b.ev(`(document.querySelectorAll('.cp2-text')[1]?.innerText||'').length > 8 && document.querySelectorAll('.cp2-step').length >= 1`);
  if (ok) break;
  await sleep(1000);
}
const a1=await b.ev(`(()=>({msgs:document.querySelectorAll('.cp2-msg').length,
  steps:document.querySelectorAll('.cp2-step').length,
  text:(document.querySelectorAll('.cp2-text')[1]?.innerText||'').slice(0,60),
  follow:document.querySelectorAll('.cp2-action').length,
  copy:[...document.querySelectorAll('.cp2-mini')].some(x=>x.textContent.includes('复制'))}))()`);
chk('问答渲染（用户+助手气泡）', a1.msgs>=2, JSON.stringify(a1));
chk('展示分析步骤', a1.steps>=1, String(a1.steps));
chk('回答有内容且可复制', a1.text.length>8 && a1.copy===true, JSON.stringify(a1.text));
chk('给出下一问建议', a1.follow>0, String(a1.follow));

// 3) Esc 收起
await b.press ? null : null;
await b.call('browser_press_key',{key:'Escape'}); await sleep(400);
const closed=await b.ev(`!document.querySelector('.cp2')`);
chk('Esc 收起面板', closed===true, String(closed));

// 4) LLM 链路上下文切换
await b.nav(B+'/?'+Date.now()+'#/llm/traces'); await sleep(2200); await openPanel();
const p2=await b.ev(`document.querySelector('.cp2-ctx')?.innerText.replace(/\\n/g,' ')`);
chk('切页后面板上下文同步（LLM 链路）', /LLM 链路/.test(String(p2)), String(p2));
b.close(); process.exit(0);
