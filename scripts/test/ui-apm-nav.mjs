// APM IA/路由回归：菜单四项、路径归属、链路探索/漏斗 Tab、旧路径清理、AI/APM 隔离。
import { start } from '../pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const nav = async p => { await b.nav(`${B}/?t=${Date.now()}#${p}`); await sleep(1500); };

await nav('/apm/services');
const items = await b.ev(`[...document.querySelectorAll('.rail-group')].find(g=>g.textContent.includes('APM'))?.querySelectorAll('.rail-item').length`);
chk('APM 菜单四项', items === 4, String(items));
for (const [p, item] of [['/apm/services', '服务'], ['/apm/traces', '链路'], ['/apm/service-map', '服务地图'], ['/apm/exceptions', '异常']]) {
  await nav(p);
  const on = await b.ev(`[...document.querySelectorAll('.rail-item.on')].map(x=>x.textContent.trim())`);
  const crumb = await b.ev(`document.querySelector('nav[aria-label="面包屑"]')?.innerText || ''`);
  chk(`${p} 高亮「${item}」且面包屑含 APM`, on.length === 1 && on[0].startsWith(item) && /APM/.test(crumb), JSON.stringify({ on, crumb }));
}
await nav('/apm/traces/funnels');
const tabs = await b.ev(`[...document.querySelectorAll('[data-testid="apm-traces-tabs"] button')].map(x=>x.innerText.trim())`);
chk('链路模块内有 探索/漏斗 两 Tab', tabs.join('/') === '探索/漏斗', JSON.stringify(tabs));
const onF = await b.ev(`[...document.querySelectorAll('.rail-item.on')].map(x=>x.textContent.trim())`);
chk('漏斗 Tab 仍归属链路菜单，不新增顶层菜单', onF.length === 1 && onF[0].startsWith('链路'), JSON.stringify(onF));
// AI/APM 隔离
await nav('/llm/traces');
const aiOn = await b.ev(`({g:document.querySelector('.rail-group.active .rail-l1-label')?.innerText, on:[...document.querySelectorAll('.rail-item.on')].map(x=>x.textContent.trim())})`);
chk('LLM 链路归 AI 可观测而非 APM', aiOn.g === 'AI 可观测' && aiOn.on.join('|').startsWith('LLM 链路'), JSON.stringify(aiOn));
await nav('/llm/apps');
for (let i=0;i<20;i++){ if (await b.ev(`document.querySelectorAll('.tbl tbody tr').length`)>0) break; await sleep(400); }
const svc = String(await b.ev(`document.querySelector('.tbl tbody tr .entity-name')?.textContent || ''`)).trim();
await nav('/llm/apps/' + encodeURIComponent(svc || 'x')); await sleep(1400);
const h = String(await b.ev('location.hash'));
const aiDetail = await b.ev(`({g:document.querySelector('.rail-group.active .rail-l1-label')?.innerText, on:[...document.querySelectorAll('.rail-item.on')].map(x=>x.textContent.trim())})`);
chk('LLM 服务详情仍走 /llm/apps/:name 且归 AI', /#\/llm\/apps\//.test(h) && aiDetail.g === 'AI 可观测', JSON.stringify({ h, aiDetail }));
// old routes unreachable
for (const old of ['/apps', '/traces', '/trace/x', '/traces/funnel', '/topology', '/problems', '/problems/x', '/problems/compare']) {
  await nav(old);
  const gone = await b.ev(`document.body.innerText.includes('页面不存在')`);
  chk(`旧路由 ${old} 不可达`, gone);
}
// 390px 响应式：APM 主要页面不得出现横向溢出
await b.call('browser_resize', { width: 390, height: 844 });
const mobileRoutes = ['/apm/services', '/apm/traces', '/apm/traces/funnels', '/apm/service-map', '/apm/exceptions'];
for (const p of mobileRoutes) {
  await nav(p); await sleep(900);
  const overflow = await b.ev(`({sw:document.documentElement.scrollWidth, iw:window.innerWidth, body:document.body.innerText.length})`);
  chk(`390px ${p} 无横向溢出`, overflow.sw <= overflow.iw + 2 && overflow.body > 20, JSON.stringify(overflow));
}
await b.call('browser_resize', { width: 1440, height: 900 });

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length ? 1 : 0);
