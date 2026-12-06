// APM 组回归：菜单命名、归属高亮、链路 ID 可区分、错误追踪空态出口。
import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};

await b.nav(B+'/#/traces'); await sleep(2400);
const apm=await b.ev(`[...document.querySelectorAll('.rail-group')].find(g=>g.textContent.includes('APM'))?.innerText.split('\\n').map(s=>s.trim()).filter(Boolean)||[]`);
chk('APM 二级项为 服务/链路/服务地图/错误追踪', ['服务','链路','服务地图','错误追踪'].every(x=>apm.includes(x)), JSON.stringify(apm));
chk('APM 不再用「普通应用」这一项', !apm.includes('普通应用'), JSON.stringify(apm));

for (const [p, wantGroup, wantItem] of [['/apps','APM','服务'],['/apps?type=standard','APM','服务'],['/llm/apps','AI 可观测','LLM 应用'],['/traces','APM','链路'],['/topology','APM','服务地图'],['/problems','APM','错误追踪']]) {
  await b.nav(B+'/#'+p); await sleep(1900);
  const s=await b.ev(`(()=>({g:document.querySelector('.rail-group.active .rail-l1-label')?.textContent, on:[...document.querySelectorAll('.rail-item.on')].map(x=>x.textContent.trim()).join('|')}))()`);
  // 菜单项可能带未处理数徽标（如 错误追踪3），用前缀匹配
  chk(`${p} 归「${wantGroup}」并高亮「${wantItem}」`, s.g===wantGroup && String(s.on).startsWith(wantItem), JSON.stringify(s));
}

// 链路 ID 至少可区分（不能 20 行全一样）
// 链路页已改为 SigNoz 风格卡片列表（List 视图），ID 在卡片里而不是表格行；
// 两种视图都取（List 默认，Table 视图仍是 .tbl 行）。
await b.nav(B+'/#/traces'); await sleep(2600);
const ids=await b.ev(`(()=>{
  const cards=[...document.querySelectorAll('[data-testid="traces-card"]')]
    .map(c=>(c.getAttribute('data-trace-id')||c.querySelector('[data-testid="traces-card-id"]')?.textContent||'').trim())
    .filter(Boolean);
  if(cards.length) return cards;
  return [...document.querySelectorAll('.tbl tbody tr')].map(tr=>tr.children[1]?.textContent.trim()).filter(Boolean);
})()`);
chk('链路 ID 不重复（可区分）', ids.length>1 && new Set(ids).size===ids.length, `${ids.length} 行 / ${new Set(ids).size} 个不同`);

// 错误追踪：空态或列表，都必须有下一步
await b.nav(B+'/#/problems'); await sleep(2200);
const st=await b.ev(`(()=>{const e=document.querySelector('.empty');return {empty:!!e, btns:e?[...e.querySelectorAll('button')].map(x=>x.textContent.trim()):[], rows:document.querySelectorAll('.tbl tbody tr').length, act:document.querySelectorAll('.tbl tbody tr button').length}})()`);
if (st.empty) chk('错误追踪空态给出可点出口', st.btns.length>=2, JSON.stringify(st.btns));
else chk('错误追踪行内可直接处理', st.act>=2, JSON.stringify(st).slice(0,120));

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
