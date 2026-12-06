// 多环境门户 UI 回归：切环境 = 换数据源（不是前端过滤），数字必须来自另一套实例
// 前置：scripts/test-env.sh（test:18792，5 条数据）+ 门户 :18700 配 OBS_ENVS
import { start } from '../pwlib.mjs';
import { spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const portOpen = (port) => new Promise(r => {
  const s = connect({ host: '127.0.0.1', port });
  s.setTimeout(400);
  s.once('connect', () => { s.destroy(); r(true); });
  s.once('error', () => r(false));
  s.once('timeout', () => { s.destroy(); r(false); });
});
// 前置的 test 环境实例（:18792）不在就自己起：
// 断言「切到 test = 另一套数字」必须有两个实例同时活着，靠"上一步刚好跑过 --fresh"太脆。
if (!(await portOpen(18792))) {
  console.log('[env] :18792 未监听 → 启动 scripts/demo/test-env.sh（5+ 条 test 独有数据）');
  spawnSync('bash', ['scripts/demo/test-env.sh'], { cwd: ROOT, stdio: 'ignore' });
  for (let i = 0; i < 40 && !(await portOpen(18792)); i++) await new Promise(r => setTimeout(r, 500));
}

const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const api = async p => (await fetch(B + '/api/v1' + p)).json();

// 每个环境各自最大的系统（界面默认选它）——用它来对比数字才公平
const topSys = async (env) => {
  const f = await api('/facets?from=6h&scope=trace&raw=1' + (env ? `&env=${env}` : ''));
  const g = (f.facets || []).find(x => x.field === 'system');
  const items = (g?.items || []).filter(i => i.value && i.value !== '-').sort((a, b) => b.count - a.count);
  return items.length ? { id: items[0].value, count: items[0].count } : { id: '', count: 0 };
};
const prodTop = await topSys('');
const testTop = await topSys('test');
const prodTotal = prodTop.count;
const testTotal = testTop.count;

await b.call('browser_resize', { width: 1440, height: 900 });
await b.ev(`localStorage.removeItem('obs:env')`);
await b.nav(B + '/#/?t=' + Date.now()); await sleep(3000);

// 1) 顶栏环境选择器：prod / test 两项（标签用中文，值用 id）
const sel = await b.ev(`(()=>{const s=document.querySelector('.envpick select');
  return s ? {opts:[...s.options].map(o=>o.textContent.trim()), vals:[...s.options].map(o=>o.value), val:s.value, disabled:s.disabled} : null})()`);
chk('顶栏有「环境」选择器且可选', !!sel && sel.disabled === false, JSON.stringify(sel));
chk('环境有两项（生产/测试）', !!sel && sel.opts.length >= 2 && sel.opts.some(o => /生产/.test(o)) && sel.opts.some(o => /测试/.test(o)), JSON.stringify(sel?.opts));
chk('环境参数用 ASCII id（prod / test）', !!sel && sel.vals.includes('prod') && sel.vals.includes('test'), JSON.stringify(sel?.vals));

// 2) 默认 prod 的数字 = 接口
await b.nav(B + '/#/llm/traces'); await sleep(2800);
const s1 = await b.ev(`document.querySelector('.llm-stats')?.innerText.replace(/\\s+/g,' ')||''`);
chk(`prod 列表 = ${prodTotal} 条`, new RegExp('^' + prodTotal + ' 条').test(s1), s1);

// 3) 切到 test → 数字变成 test 实例的（物理隔离）
await b.ev(`(()=>{const s=document.querySelector('.envpick select');s.value='test';
  s.dispatchEvent(new Event('change',{bubbles:true}));return 1})()`);
await sleep(3400);
const envLs = await b.ev(`localStorage.getItem('obs:env')`);
chk('切到 test 后记住 obs:env=test', envLs === 'test', String(envLs));
const s2 = await b.ev(`document.querySelector('.llm-stats')?.innerText.replace(/\\s+/g,' ')||''`);
chk(`test 列表 = ${testTotal} 条（不是 prod 的 ${prodTotal}）`, new RegExp('^' + testTotal + ' 条').test(s2), s2);
const testSys = await b.ev(`localStorage.getItem('obs:system')||''`);
chk('切环境后系统作用域自动切到新环境的系统', !!testSys && testSys !== prodTop.id, `${prodTop.id} → ${testSys}`);
const reqs = await b.ev(`(performance.getEntriesByType('resource')||[]).map(e=>e.name).filter(u=>u.includes('/api/v1/'))`);
chk('切环境后请求带 env=test', reqs.some(u => /[?&]env=test/.test(u)), JSON.stringify(reqs.slice(-3)));

// 4) 切回 prod → 回到 prod 的数字（没有串）
await b.ev(`(()=>{const s=document.querySelector('.envpick select');s.value='prod';
  s.dispatchEvent(new Event('change',{bubbles:true}));return 1})()`);
await sleep(3400);
const s3 = await b.ev(`document.querySelector('.llm-stats')?.innerText.replace(/\\s+/g,' ')||''`);
chk(`切回 prod = ${prodTotal} 条`, new RegExp('^' + prodTotal + ' 条').test(s3), s3);

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length ? 1 : 0);
