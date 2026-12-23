// 时间范围回归：顶栏唯一下拉（预设 / 自然日 / 日历自定义 / 最近使用 / 跨页保持）
import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};
const api=async p=>(await fetch(B+'/api/v1'+p)).json();
const openMenu=async()=>{await b.ev(`(()=>{const t=document.querySelector('.topbar .timerange');if(!t)return 0;t.click();return 1})()`); await sleep(450);};
const menuCount=()=>b.ev(`document.querySelectorAll('[data-testid="timerange-menu"]').length`);
const btnText=()=>b.ev(`document.querySelector('.topbar .timerange')?.innerText.replace(/\\s+/g,' ').trim()||''`);

await b.call('browser_resize',{width:1440,height:900});
await b.ev(`localStorage.removeItem('obs:win'); localStorage.removeItem('obs:winRecent')`);
await b.nav(B+'/#/cost'); await sleep(2400);

// 1) 顶栏存在唯一入口，页面内不再有
const c1=await b.ev(`document.querySelectorAll('.topbar .timerange').length`);
const c2=await b.ev(`document.querySelectorAll('.timerange').length`);
chk('顶栏有唯一时间入口', c1===1, String(c1));
chk('页面内不再重复展示时间控件', c2===1, `${c2} 个`);

// 2) 面板结构：预设 + 自然日 + 日历 + 时分
await openMenu();
const panel = await b.ev(`(()=>{
  const m=document.querySelector('[data-testid="timerange-menu"]');
  return {
    preset: [...document.querySelectorAll('[data-testid="timerange-menu"] .trp-item')].map(x=>x.innerText.replace(/\\s+/g,' ').trim()),
    groups: [...document.querySelectorAll('[data-testid="timerange-menu"] .trp-group')].map(x=>x.innerText.trim()),
    days: document.querySelectorAll('[data-testid="trp-day"]').length,
    from: !!document.querySelector('[data-testid="trp-from-time"]'),
    to: !!document.querySelector('[data-testid="trp-to-time"]'),
    tz: /GMT/.test(m?.innerText||''),
    active: document.querySelectorAll('[data-testid="timerange-menu"] .tr-chip.on').length,
  };
})()`);
chk('预设含 5 档 + 自然日（今天/昨天/本周/上周）',
  ['过去 15 分钟','过去 1 小时','过去 6 小时','过去 24 小时','过去 7 天'].every(x=>panel.preset.some(p=>p.startsWith(x)))
  && ['今天','昨天','本周','上周'].every(x=>panel.preset.some(p=>p.startsWith(x))),
  JSON.stringify(panel.preset));
chk('面板有日历（≥28 天）与起止时分输入', panel.days>=28 && panel.from && panel.to, JSON.stringify({days:panel.days,from:panel.from,to:panel.to}));
chk('显示本地时区', panel.tz===true, String(panel.tz));
chk('当前窗口有唯一选中态', panel.active===1, String(panel.active));

// 3) 选 7 天 → 标签/URL/数据窗口一致
await b.ev(`(()=>{const x=[...document.querySelectorAll('[data-testid="timerange-menu"] .trp-item')].find(i=>/过去 7 天/.test(i.innerText));x&&x.click();return 1})()`);
await sleep(2200);
chk('标签显示过去 7 天', /7 天/.test(await btnText()), await btnText());
chk('URL 带 win=7d', /win=7d/.test(decodeURIComponent(await b.ev('location.hash'))), await b.ev('location.hash'));
const tr7=(await api('/apm/traces?from=7d&limit=1')).total;
chk('7 天窗口确实有数据（接口口径一致）', tr7>0, `api=${tr7}`);

// 4) 跨页面保持
await b.nav(B+'/#/llm/apps'); await sleep(2000);
chk('换页后仍是过去 7 天', /7 天/.test(await btnText()), await btnText());

// 5) 日历自定义：点两个日期 → 应用 → 绝对范围
await openMenu();
const picked = await b.ev(`(async()=>{
  const days=[...document.querySelectorAll('[data-testid="trp-day"]')];
  const pick=(n)=>{const d=days.find(x=>x.textContent.trim()===String(n)); if(!d) return false; d.click(); return true};
  const a=pick(1); await new Promise(r=>setTimeout(r,120));
  const c=pick(5); await new Promise(r=>setTimeout(r,120));
  return {a,c, edges:[...document.querySelectorAll('.trp-day.edge')].map(x=>x.textContent.trim()), toTime:document.querySelector('[data-testid="trp-to-time"]')?.value};
})()`);
chk('日历可选起止日期（选区高亮 + 自动带出结束时间）',
  picked.a && picked.c && picked.edges.length===2 && !!picked.toTime, JSON.stringify(picked));
const applied = await b.ev(`(()=>{const btn=document.querySelector('[data-testid="trp-apply"]');if(!btn)return 'no-btn';btn.click();return 'ok'})()`);
// 应用后面板会关闭；等它关（而不是固定 sleep），避免偶发读到旧 hash
for (let i=0;i<20 && (await menuCount())>0;i++) await sleep(150);
await sleep(600);
const hashAbs=decodeURIComponent(await b.ev('location.hash'));
if (!/win=\d{10,}/.test(hashAbs)) {
  console.log('[debug/apply]', JSON.stringify({ applied, hashAbs, ls: await b.ev(`localStorage.getItem('obs:win')`),
    label: await btnText(), panelOpen: (await menuCount()) > 0 }));
}
chk('自定义后 URL 带绝对范围', /win=\d{10,}/.test(hashAbs), hashAbs);
chk('标签显示具体区间', /→/.test(await btnText()), await btnText());

// 6) 最近使用（复用 SigNoz 的 Recently used 思路）
await openMenu();
const recent = await b.ev(`(()=>{
  const items=[...document.querySelectorAll('[data-testid="timerange-menu"] .trp-item')];
  const idx=items.findIndex(x=>/最近使用/.test(x.closest('[data-testid="timerange-menu"]')?.innerText||''));
  return { hasGroup:/最近使用/.test(document.querySelector('[data-testid="timerange-menu"]')?.innerText||''),
    saved: !!localStorage.getItem('obs:winRecent') };
})()`);
chk('面板出现「最近使用」并落 localStorage', recent.hasGroup && recent.saved, JSON.stringify(recent));

// 7) Esc / 点外部 关闭
await b.call('browser_press_key',{key:'Escape'}); await sleep(300);
chk('Esc 可关闭', (await menuCount())===0, '');
await openMenu();
const beforeOut = await menuCount();
// 点左侧分组标题（只折叠分组、不跳页）——面板外的一次真实点击
const hashBeforeOut = await b.ev('location.hash');
await b.call('browser_click', { element: '左侧「APM」分组', target: 'button.rail-l1:has-text("APM")' });
await sleep(400);
const afterOut = await menuCount();
chk('点面板外部可关闭', beforeOut===1 && afterOut===0,
  JSON.stringify({ beforeOut, afterOut, hash: await b.ev('location.hash'), hashBeforeOut }));

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
