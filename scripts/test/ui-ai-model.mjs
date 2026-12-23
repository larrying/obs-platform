// AI 助手真实模型回归：状态/模型名、SSE 回答（非离线）、工具步骤、引用可点
import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};

const st=await (await fetch(B+'/api/v1/ai/status')).json();
chk('后端已启用模型', st.enabled===true && /deepseek/.test(String(st.model)), JSON.stringify(st));

await b.nav(B+'/?'+Date.now()+'#/apm/exceptions'); await sleep(2400);
await b.ev(`(()=>{const x=[...document.querySelectorAll('button')].find(b=>b.textContent.includes('AI 助手'));x&&x.click();return 1})()`);
await sleep(700);
const head=await b.ev(`document.querySelector('.cp2-sub')?.textContent||''`);
chk('面板显示真实模型名', /deepseek-v4\.1-flash/.test(head), head);

await b.ev(`(()=>{const s=document.querySelector('.cp2-sug');s&&s.click();return 1})()`);
// 真实模型 + 工具循环，最多等 45s
let answer='';
for (let i=0;i<45;i++) {
  await sleep(1000);
  answer=await b.ev(`(document.querySelectorAll('.cp2-text')[1]?.innerText||'')`);
  if (answer.length>60 && !/^\s*$/.test(answer)) break;
}
chk('模型返回了实质回答（非空、非报错）', answer.length>60 && !/回答失败|\[/.test(answer.slice(0,20)), answer.slice(0,80));
chk('不是离线分析兜底', !/离线分析/.test(answer), answer.slice(-60));
const steps=await b.ev(`document.querySelectorAll('.cp2-step').length`);
chk('展示工具调用步骤', steps>=1, String(steps));
const refs=await b.ev(`[...document.querySelectorAll('.cp2-ref')].filter(x=>!x.disabled).length`);
chk('引用可点（至少一条）', refs>=1, String(refs));
const follow=await b.ev(`document.querySelectorAll('.cp2-action').length`);
chk('给出后续问题', follow>=1, String(follow));

// 点第一个可点引用 → 跳转并收起
if (refs>0) {
  await b.ev(`(()=>{const r=[...document.querySelectorAll('.cp2-ref')].find(x=>!x.disabled);r&&r.click();return 1})()`);
  await sleep(1500);
  const h=await b.ev('location.hash');
  chk('点引用可跳转到对应实体', /^#\/(trace|problems|alerts|apps)/.test(String(h)) && !(await b.ev(`!!document.querySelector('.cp2')`)), h);
}

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
