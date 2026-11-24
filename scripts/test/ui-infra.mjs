// 基础设施三件套（主机/容器/数据库/中间件）的 IA 与自洽性回归。
// 用法：node scripts/ui-infra.mjs [base] [cdp]
import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};
const num=(s)=>{const m=String(s).replace(/,/g,'').match(/-?\d+(\.\d+)?/);return m?Number(m[0]):NaN;};

// 1) 菜单：指标 / 基础设施 两条 L1，基础设施 4 个资源页
await b.nav(B+'/#/hosts'); await sleep(2400);
const nav = await b.ev(`(()=>({
  l1: [...document.querySelectorAll('.rail-l1-label')].map(x=>x.textContent.trim()),
  infra: [...document.querySelectorAll('.rail-group')].find(g=>g.textContent.includes('基础设施'))?.innerText.split('\\n').map(s=>s.trim()).filter(Boolean)||[],
}))()`);
chk('L1 拆分为「指标」「基础设施」', nav.l1.includes('指标') && nav.l1.includes('基础设施') && !nav.l1.some(x=>x.includes('指标与基础设施')), JSON.stringify(nav.l1));
chk('基础设施含 主机/容器/数据库/中间件', ['主机','容器','数据库','中间件'].every(x=>nav.infra.includes(x)), JSON.stringify(nav.infra));

// 2) 四个资源页都能打开且归组正确
for (const [path,label] of [['/hosts','主机'],['/containers','容器'],['/databases','数据库'],['/middleware','中间件']]) {
  await b.nav(B+'/#'+path); await sleep(2000);
  const s = await b.ev(`(()=>({g:document.querySelector('.rail-group.active .rail-l1-label')?.textContent.trim(),
    title:(document.querySelector('.ph-title')?.innerText||'').split('\\n')[0].trim(),
    rows: document.querySelectorAll('.tbl tbody tr').length, kpis: document.querySelectorAll('.kpi').length}))()`);
  chk(`${label} 页归组「基础设施」`, s.g==='基础设施', s.g);
  chk(`${label} 页有 KPI + 实例行`, s.kpis>=3 && s.rows>0, JSON.stringify(s));
}

// 3) KPI 与实例行同源（主机 CPU = 行均值）
await b.nav(B+'/#/hosts'); await sleep(2000);
const hk = await b.ev(`(()=>{
  const k=[...document.querySelectorAll('.kpi')].find(x=>x.innerText.startsWith('CPU'));
  const rows=[...document.querySelectorAll('.tbl tbody tr')].map(tr=>tr.children[2]?.textContent);
  return {kpi:k?.querySelector('.kpi-value')?.textContent, cols:rows};
})()`);
const cpuKpi=num(hk.kpi), cpuMean=hk.cols.map(num).reduce((a,c)=>a+c,0)/hk.cols.length;
chk('主机 CPU KPI = 实例列均值', Math.abs(cpuKpi-cpuMean)<=0.6, `kpi=${cpuKpi} mean=${cpuMean.toFixed(1)}`);

// 4) 中间件 Kafka 积压 KPI 只统计 kafka 实例
await b.nav(B+'/#/middleware'); await sleep(2000);
const mk = await b.ev(`(()=>{
  const k=[...document.querySelectorAll('.kpi')].find(x=>x.innerText.startsWith('Kafka 积压'));
  const rows=[...document.querySelectorAll('.tbl tbody tr')];
  const lag=rows.filter(tr=>/kafka/.test(tr.innerText)).map(tr=>tr.children[4]?.textContent);
  return {kpi:k?.querySelector('.kpi-value')?.textContent, foot:k?.innerText.split('\\n').pop(), lag};
})()`);
const lagKpi=num(mk.kpi), lagMean=mk.lag.map(num).reduce((a,c)=>a+c,0)/Math.max(1,mk.lag.length);
chk('Kafka 积压 KPI = kafka 实例均值', Math.abs(lagKpi-lagMean)<=1, `kpi=${lagKpi} mean=${lagMean}`);
chk('KPI 标注了实例数', /个实例均值/.test(String(mk.foot)), String(mk.foot));

// 4b) 小数位：秒/无量纲保留 1 位（1.1s 不能显示成 1s）
await b.nav(B+'/#/databases'); await sleep(2000);
const lagText = await b.ev(`document.querySelectorAll('.kpi')[2]?.innerText || ''`);
chk('主从延迟保留 1 位小数', /\d+\.\d+s/.test(String(lagText)), String(lagText).replace(/\n/g,' '));
await b.nav(B+'/#/middleware'); await sleep(2000);
const mwSub = await b.ev(`(()=>{const c=[...document.querySelectorAll('.card-sub')].map(x=>x.textContent);return c})()`);
chk('图表副标题说明实例数（口径可见）', (mwSub||[]).some(t=>/个实例合计/.test(String(t))), JSON.stringify(mwSub).slice(0,120));

// 5) 主机详情：可下钻 + 列出该机容器
await b.nav(B+'/#/hosts'); await sleep(1800);
await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');tr&&tr.click();return 1})()`);
await sleep(1600);
const hd = await b.ev(`(()=>({hash:location.hash, rows:document.querySelectorAll('.tbl tbody tr').length, hasBack:[...document.querySelectorAll('button')].some(x=>/基础设施/.test(x.textContent))}))()`);
chk('主机行可进入详情', /#\/hosts\/node-prod/.test(hd.hash), hd.hash);
chk('主机详情列出该机容器', hd.rows>0, hd.rows);
chk('主机详情有返回入口', hd.hasBack===true, '');

// 6) 跨资源跳转：容器节点 → 主机；服务依赖 → 数据库
await b.nav(B+'/#/containers'); await sleep(2000);
await b.ev(`(()=>{const a=[...document.querySelectorAll('.tbl tbody td a')].find(x=>/node-prod/.test(x.textContent));a&&a.click();return 1})()`);
await sleep(1500);
chk('容器页节点 → 主机详情', /#\/hosts\//.test(await b.ev('location.hash')), await b.ev('location.hash'));

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
