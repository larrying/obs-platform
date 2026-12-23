// APM IA 回归：新 /apm/* 路由、四项侧栏、路径归属、旧路由清理。
import { start } from '../pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };

await b.nav(B + '/#/apm/services'); await sleep(2200);
const apm = await b.ev(`[...document.querySelectorAll('.rail-group')].find(g=>g.textContent.includes('APM'))?.innerText.split('\\n').map(s=>s.trim()).filter(Boolean)||[]`);
chk('APM 二级项恰为 服务/链路/服务地图/异常', ['服务', '链路', '服务地图', '异常'].every(x => apm.includes(x)) && !apm.includes('漏斗'), JSON.stringify(apm));

for (const [p, wantGroup, wantItem] of [
  ['/apm/services', 'APM', '服务'],
  ['/apm/services?type=standard', 'APM', '服务'],
  ['/apm/traces', 'APM', '链路'],
  ['/apm/traces/funnels', 'APM', '链路'],
  ['/apm/service-map', 'APM', '服务地图'],
  ['/apm/exceptions', 'APM', '异常'],
  ['/llm/apps', 'AI 可观测', '应用与智能体'],
  ['/llm/traces', 'AI 可观测', 'LLM 链路'],
]) {
  await b.nav(B + '/?t=' + Date.now() + '#' + p); await sleep(1700);
  const s = await b.ev(`(()=>({g:document.querySelector('.rail-group.active .rail-l1-label')?.textContent, on:[...document.querySelectorAll('.rail-item.on')].map(x=>x.textContent.trim()).join('|')}))()`);
  chk(`${p} 归「${wantGroup}」并高亮「${wantItem}」`, s.g === wantGroup && String(s.on).startsWith(wantItem), JSON.stringify(s));
}

// 详情页归属（服务/链路/异常）
for (const [p, want] of [
  ['/apm/services/api', 'APM'],
  ['/apm/exceptions/error_rate:all', 'APM'],
]) {
  await b.nav(B + '/#/' + p.slice(1)); await sleep(1500);
  const g = await b.ev(`document.querySelector('.rail-group.active .rail-l1-label')?.textContent.trim() || ''`);
  chk(`${p} 详情归属 ${want}`, g === want, g);
}

// 链路 ID 不重复，旧 APM 路由不可达
await b.nav(B + '/#/apm/traces?t=' + Date.now());
for (let i = 0; i < 40; i++) {
  const st = await b.ev(`({loading:document.body.innerText.includes('Loading'),n:document.querySelectorAll('.tbl tbody tr').length})`);
  if (!st.loading && st.n > 0) break;
  await sleep(400);
}
const ids = await b.ev(`(()=>{
  const hs=[...document.querySelectorAll('.tbl thead th')].map(x=>x.textContent.trim());
  const ti=hs.findIndex(h=>h.includes('链路 ID'));
  return [...document.querySelectorAll('.tbl tbody tr')].map(tr=>tr.children[ti>=0?ti:0]?.textContent.trim()).filter(Boolean);
})()`);
chk('链路 ID 不重复（可区分）', ids.length > 1 && new Set(ids).size === ids.length, `${ids.length} 行 / ${new Set(ids).size} 个不同`);

for (const old of ['/apps', '/traces', '/trace/x', '/traces/funnel', '/topology', '/problems', '/problems/x']) {
  await b.nav(B + '/#/' + old.slice(1)); await sleep(900);
  const txt = await b.ev(`document.body.innerText`);
  const notFound = await b.ev(`!!document.querySelector('.page-header') && document.body.innerText.includes('页面不存在')`);
  chk(`旧路由 ${old} 不可达`, notFound || !/服务列表|链路探索/.test(txt), txt.slice(0, 80));
}

// 漏斗页与链路页高亮不串
await b.nav(B + '/#/apm/traces/funnels'); await sleep(1400);
const onF = await b.ev(`[...document.querySelectorAll('.rail-item.on')].map(x=>x.textContent.trim())`);
chk('漏斗在链路模块内（侧栏只亮链路）', onF.length === 1 && onF[0].startsWith('链路'), JSON.stringify(onF));

// 异常列表与详情
await b.nav(B + '/#/apm/exceptions'); await sleep(1800);
const st = await b.ev(`({rows:document.querySelectorAll('[data-testid="exceptions-table"] tbody tr').length, empty:!!document.querySelector('.empty'), btns:document.querySelectorAll('.empty button').length})`);
chk('异常页可达（有数据行或可操作空态）', st.rows > 0 || (st.empty && st.btns >= 1), JSON.stringify(st));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length ? 1 : 0);
