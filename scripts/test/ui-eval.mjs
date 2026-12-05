// 评估闭环 UI 回归（A1/A2/A3/A7/A9/A12/U5/U8）：这些是 2026-12 新增能力，防止悄悄退化。
import { start } from '../pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };

await b.call('browser_resize', { width: 1440, height: 900 });

// 自备数据：fresh 环境下数据集/标注队列是空的，直接查表会误判成“功能缺失”。
// 用平台自己的 API 造最小样本（幂等：名字带时间戳，避免重复运行冲突）。
const api = async (path, init) => {
  const r = await fetch(B + '/api/v1' + path, init);
  return r.json();
};
const stamp = Date.now();
const ds = await api('/datasets', { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: 'ui-eval-' + stamp }) });
if (ds?.dataset?.id) {
  await api('/datasets/' + encodeURIComponent(ds.dataset.id) + '/items/import', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ csv: 'input,expected\n问题1,回答1\n问题2,回答2' }) });
}
const tr = await api('/traces?from=6h&limit=1');
const tid = tr?.traces?.[0]?.trace_id;
if (tid) {
  await api('/annotations', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ queue: 'ui-eval', trace_id: tid, service: 'llm-bot', reason: 'ui-eval 样本' }) });
}

// A1 + U8：评估器表格有「评分类型」列与 6 个真开关
await b.nav(B + '/#/quality'); await sleep(3200);
const ev = await b.ev(`(()=>({
  scaleCol:[...document.querySelectorAll('.tbl thead th')].some(t=>t.innerText.includes('评分类型')),
  selects:document.querySelectorAll('.tbl select').length,
  switches:document.querySelectorAll('[role=switch]').length,
}))()`);
chk('A1 评估器有「评分类型」列', ev.scaleCol, JSON.stringify(ev));
chk('A1 每种评分类型可选（≥6 个下拉）', ev.selects >= 6, ev.selects);
chk('U8 启用是真开关（≥6 个 role=switch）', ev.switches >= 6, ev.switches);

// A2：趋势图区存在（不再被 trend.length>1 隐藏）
await b.ev(`(()=>{const t=[...document.querySelectorAll('.tab')].find(x=>x.innerText.startsWith('评估器')); t?.click();})()`); await sleep(900);
const trend = await b.ev(`(()=>({has:document.body.innerText.includes('通过率'), canvas:document.querySelectorAll('canvas,svg').length}))()`);
chk('A2 评估趋势图渲染（通过率 + 图表）', trend.has && trend.canvas > 0, JSON.stringify(trend));

// A3：数据集行有「导入 CSV」
await b.nav(B + '/#/quality?tab=experiments'); await sleep(3000);
const imp = await b.ev(`(()=>({btn:[...document.querySelectorAll('button')].some(x=>/导入 CSV/.test(x.innerText)), cards:[...document.querySelectorAll('.card-title')].map(x=>x.innerText)}))()`);
chk('A3 数据集有「导入 CSV」入口', imp.btn, JSON.stringify(imp.cards));

// A7：标注页有「指派」列 + 复核进度
await b.nav(B + '/#/annotations'); await sleep(2600);
const an = await b.ev(`(()=>({
  cols:[...document.querySelectorAll('.tbl thead th')].map(t=>t.innerText.trim()),
  progress:document.body.innerText.includes('复核进度'),
}))()`);
chk('A7 标注表有「指派」列', an.cols.includes('指派'), JSON.stringify(an.cols));
chk('A7 标注页有「复核进度」', an.progress, JSON.stringify(an));

// A12：勾选链路后批量条有「加入标注队列」
await b.nav(B + '/#/llm/traces'); await sleep(2800);
await b.ev(`(()=>{document.querySelector('.tbl tbody tr input[type=checkbox]')?.click();})()`); await sleep(700);
const batch = await b.ev(`[...document.querySelectorAll('.viewsbar button')].map(x=>x.innerText.trim())`);
chk('A12 批量操作含「加入标注队列」', batch.includes('加入标注队列'), JSON.stringify(batch));

// A9：成本页价目表可编辑
await b.nav(B + '/#/cost'); await sleep(2600);
await b.ev(`(()=>{[...document.querySelectorAll('button')].find(x=>x.innerText.trim()==='编辑')?.click();})()`); await sleep(700);
const price = await b.ev(`(()=>({inputs:document.querySelectorAll('.tbl input').length, save:[...document.querySelectorAll('button')].some(x=>x.innerText.includes('保存价目表'))}))()`);
chk('A9 价目表可编辑（输入框 + 保存）', price.inputs > 3 && price.save, JSON.stringify(price));

// U5：指标页「保存视图」真保存
await b.nav(B + '/#/metrics'); await sleep(2400);
await b.ev(`(()=>{[...document.querySelectorAll('button')].find(x=>x.innerText.trim()==='保存视图')?.click();})()`); await sleep(800);
const mv = await b.ev(`(()=>({bar:document.body.innerText.includes('已存视图'), chips:document.querySelectorAll('.chip').length}))()`);
chk('U5 指标保存视图写入 localStorage 并展示', mv.bar && mv.chips > 0, JSON.stringify(mv));

// X1/X3：已删除的入口不再存在
chk('X1「健康基线」tab 已移除', !(await b.ev(`document.body.innerText.includes('健康基线')`)));
await b.nav(B + '/#/logs'); await sleep(2200);
chk('X3「日志管道」入口已移除', !(await b.ev(`[...document.querySelectorAll('.rail-item')].some(x=>x.innerText.includes('管道'))`)));

const bad = res.filter(([, ok]) => !ok).map(([n]) => n);
console.log(`\n${res.length - bad.length}/${res.length} passed` + (bad.length ? '\nFAILED: ' + bad.join(', ') : ''));
b.close(); process.exit(bad.length ? 1 : 0);
