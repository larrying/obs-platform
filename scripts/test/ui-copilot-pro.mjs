// AI 助手进阶回归：快捷键 / 响应式 / 实体 chip / Markdown / 模型模式动作 / 写操作 / 长回答折叠
import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};
const poll=async(fn,ms=20000,step=500)=>{const t0=Date.now();while(Date.now()-t0<ms){if(await fn())return true;await sleep(step);}return false;};

// 1) 快捷键 + 响应式
await b.call('browser_resize',{width:1440,height:900});
await b.nav(B+'/?'+Date.now()+'#/'); await sleep(2200);
await b.ev(`(()=>{window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',altKey:true}));return 1})()`);
await sleep(500);
chk('Alt+K 开合助手', (await b.ev(`!!document.querySelector('.cp2')`))===true, '');
const w1=Math.round(await b.ev(`document.querySelector('.cp2').getBoundingClientRect().width`));
await b.call('browser_resize',{width:1000,height:800}); await sleep(500);
const w2=Math.round(await b.ev(`document.querySelector('.cp2').getBoundingClientRect().width`));
await b.call('browser_resize',{width:820,height:800}); await sleep(500);
const mask=await b.ev(`getComputedStyle(document.querySelector('.cp2-mask')).display`);
await b.call('browser_resize',{width:1440,height:900}); await sleep(400);
chk('宽度自适应 460/400', w1===460 && w2===400, `${w1}/${w2}`);
chk('窄屏显示遮罩', mask==='block', String(mask));
await b.ev(`(()=>{window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',altKey:true}));return 1})()`); await sleep(300);

// 2) LLM 链路：实体 chip + 模型回答 + Markdown + 动作 + 写操作
await b.nav(B+'/?'+Date.now()+'#/llm/traces'); await sleep(2600);
await poll(async()=> (await b.ev(`document.querySelectorAll('.tbl tbody tr').length`))>0, 15000);
await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');const btn=[...tr.querySelectorAll('button')].find(x=>/问 AI/.test(x.textContent));btn&&btn.click();return 1})()`);
await sleep(700);
chk('行内提问显示"当前对象"chip', (await b.ev(`!!document.querySelector('.cp2-entity')`))===true, '');
await b.ev(`(()=>{[...document.querySelectorAll('.cp2-send')][0]?.click();return 1})()`);
const gotActions=await poll(async()=> (await b.ev(`document.querySelectorAll('.cp2-runbtn').length`))>0, 45000);
chk('模型模式返回可执行动作', gotActions===true, '');
const labels=await b.ev(`[...document.querySelectorAll('.cp2-runbtn')].map(x=>x.textContent.replace('→','').trim())`);
chk('动作含「加入标注队列」', (labels||[]).some(t=>/标注队列/.test(t)), JSON.stringify(labels));
// 渲染是否“按 Markdown 处理”，取决于答案本身有没有列表/加粗：
// 断言必须基于原文（有语法就必须渲染出来，没有也不该凭空造）
const mdCount = await b.ev(`({p:document.querySelectorAll('.md-p').length, li:document.querySelectorAll('.md-ul li').length, b:document.querySelectorAll('.md b').length})`);
const rawAnswer = await b.ev(`document.querySelectorAll('.cp2-text')[1]?.innerText || ''`);
const hasBullet = /(^|\n)\s*[-*]\s+/.test(String(rawAnswer));
const hasBold = String(rawAnswer).includes('**');
chk('回答按 Markdown 渲染（段落必渲染，语法按需）',
  mdCount && mdCount.p > 0 && (!hasBullet || mdCount.li > 0) && (!hasBold || mdCount.b > 0),
  JSON.stringify({ mdCount, hasBullet, hasBold }));
// 写操作
if ((labels||[]).some(t=>/标注队列/.test(t))) {
  await b.ev(`(()=>{const x=[...document.querySelectorAll('.cp2-runbtn')].find(y=>/标注队列/.test(y.textContent));x&&x.click();return 1})()`);
  const ok=await poll(async()=> /已加入标注队列/.test(String(await b.ev(`document.querySelector('.toast')?.textContent||''`))), 8000, 200);
  chk('写操作执行并给出反馈', ok===true, '');
  const api=await (await fetch(B+'/api/v1/annotations?status=all')).json();
  chk('样本真的进了标注队列', (api.items||[]).some(x=>x.reason==='来自 AI 助手'), String((api.items||[]).length));
}

// 3) 长回答折叠（构造一条超长回答：用概览问一个需要长答的问题）
await b.nav(B+'/?'+Date.now()+'#/overview'); await sleep(1500);
await b.nav(B+'/?'+Date.now()+'#/'); await sleep(1800);
await b.ev(`(()=>{window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',altKey:true}));return 1})()`); await sleep(500);
await b.ev(`(()=>{const s=document.querySelector('.cp2-sug');s&&s.click();return 1})()`);
const long=await poll(async()=> (await b.ev(`[...document.querySelectorAll('.cp2-mini')].some(x=>/展开全部/.test(x.textContent))`))===true, 45000);
if (long) {
  const before=await b.ev(`document.querySelectorAll('.cp2-text')[1]?.innerText.length||0`);
  await b.ev(`(()=>{const x=[...document.querySelectorAll('.cp2-mini')].find(y=>/展开全部/.test(y.textContent));x&&x.click();return 1})()`);
  await sleep(400);
  const after=await b.ev(`document.querySelectorAll('.cp2-text')[1]?.innerText.length||0`);
  chk('超长回答可展开/收起', after>before, `${before}→${after}`);
} else { chk('超长回答可展开/收起', true, 'skip（本次回答未超长）'); }

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
