// 时间范围回归：顶栏唯一下拉（预设 / 自定义 / 跨页面保持 / 关闭方式）
import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};
const api=async p=>(await fetch(B+'/api/v1'+p)).json();
const openMenu=async()=>{await b.ev(`(()=>{const t=document.querySelector('.topbar .timerange');if(!t)return 0;t.click();return 1})()`); await sleep(450);};
const menuCount=()=>b.ev(`document.querySelectorAll('.timerange-menu').length`);
const btnText=()=>b.ev(`document.querySelector('.topbar .timerange')?.innerText.replace(/\\s+/g,' ').trim()||''`);

await b.call('browser_resize',{width:1440,height:900});
await b.ev(`localStorage.removeItem('obs:win')`);
await b.nav(B+'/#/cost'); await sleep(2400);

// 1) 顶栏存在唯一入口，页面内不再有
const c1=await b.ev(`document.querySelectorAll('.topbar .timerange').length`);
const c2=await b.ev(`document.querySelectorAll('.timerange').length`);
chk('顶栏有唯一时间入口', c1===1, String(c1));
chk('页面内不再重复展示时间控件', c2===1, `${c2} 个`);

// 2) 预设 5 个 + 选中标记
await openMenu();
const items=await b.ev(`[...document.querySelectorAll('.timerange-menu .menu-item')].map(x=>x.innerText.replace(/\\s+/g,' ').trim())`);
chk('菜单含 5 预设 + 今天/昨天 + 自定义入口', items.length===8, JSON.stringify(items));
chk('当前窗口有选中态', (await b.ev(`document.querySelectorAll('.timerange-menu .tr-chip.on').length`))===1, JSON.stringify(items));

// 3) 选 7 天 → 标签/URL/数据窗口一致
await b.ev(`(()=>{const x=[...document.querySelectorAll('.timerange-menu .menu-item')].find(i=>/过去 7 天/.test(i.innerText));x&&x.click();return 1})()`);
await sleep(2200);
chk('标签显示过去 7 天', /7 天/.test(await btnText()), await btnText());
chk('URL 带 win=7d', /win=7d/.test(decodeURIComponent(await b.ev('location.hash'))), await b.ev('location.hash'));
const tr7=(await api('/traces?from=7d&limit=1')).total;
chk('7 天窗口确实有数据（接口口径一致）', tr7>0, `api=${tr7}`);

// 4) 跨页面保持
await b.nav(B+'/#/llm/apps'); await sleep(2000);
chk('换页后仍是过去 7 天', /7 天/.test(await btnText()), await btnText());

// 5) 自定义区间：填时间 → 应用
await openMenu();
await b.ev(`(()=>{const x=[...document.querySelectorAll('.timerange-menu .tr-custom-entry')][0];x&&x.click();return 1})()`);
await sleep(300);
const fstr = new Date(Date.now() - 2*3600_000).toISOString().slice(0,16);
const tstr = new Date(Date.now() - 1*3600_000).toISOString().slice(0,16);
await b.ev(`(()=>{const ins=[...document.querySelectorAll('.timerange-menu input[type=datetime-local]')];if(ins.length<2)return 0;
 const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
 set.call(ins[0], ${JSON.stringify(fstr)}); ins[0].dispatchEvent(new Event('input',{bubbles:true}));
 set.call(ins[1], ${JSON.stringify(tstr)}); ins[1].dispatchEvent(new Event('input',{bubbles:true}));
 return 1})()`);
await sleep(300);
await b.ev(`(()=>{const x=[...document.querySelectorAll('.timerange-menu button')].find(b=>b.textContent.trim()==='应用');x&&x.click();return 1})()`);
await sleep(1800);
const hashAbs=decodeURIComponent(await b.ev('location.hash'));
chk('自定义后 URL 带绝对范围', /win=\d{10,}/.test(hashAbs), hashAbs);
chk('标签显示具体区间', /→/.test(await btnText()), await btnText());

// 6) Esc / 点外部 关闭
await openMenu();
await b.call('browser_press_key',{key:'Escape'}); await sleep(300);
chk('Esc 可关闭', (await menuCount())===0, '');
await openMenu();
await b.ev(`document.body.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}))`); await sleep(300);
chk('点外部可关闭', (await menuCount())===0, '');

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
