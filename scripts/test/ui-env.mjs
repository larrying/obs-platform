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
  const g = (f.facets || []).find(x => x.field === 'namespace');
  const items = (g?.items || []).filter(i => i.value && i.value !== '-').sort((a, b) => b.count - a.count);
  return items.length ? { id: items[0].value, count: items[0].count } : { id: '', count: 0 };
};
// 系统默认值是按「LLM 链路数」挑的（shell.tsx），所以这里也必须带 query=kind:llm 取 top 系统；
// 不带过滤器会挑到「APM 量大但无 LLM」的系统，期望值与页面必然对不上。
const topSysLlm = async (env) => {
  const f = await api('/facets?from=24h&scope=trace&raw=1&query=' + encodeURIComponent('kind:llm') + (env ? `&env=${env}` : ''));
  const g = (f.facets || []).find(x => x.field === 'namespace');
  const items = (g?.items || []).filter(i => i.value && i.value !== '-').sort((a, b) => b.count - a.count);
  return items.length ? { id: items[0].value, count: items[0].count } : { id: '', count: 0 };
};
const prodTop = await topSysLlm('');
const testTop = await topSysLlm('test');
// 页面断言的是 LLM 链路（/llm/traces → /traces?filter=kind:llm）的命中数，
// 所以对比值也必须按 kind:llm 取，不能拿「所有链路」的系统最大计数来比。
// 页面是「环境 + 系统作用域 + kind:llm」三重过滤，对比值必须同口径：
// 取该环境里最大的系统，再叠加 kind:llm 数。
// 24h 窗口：test 实例可能已经跑了几小时，6h 会把它的种子数据过滤掉（数据漂移，不是代码问题）
const llmTotal = async (env, sys) =>
  (await api('/traces?from=24h&limit=1&query=' + encodeURIComponent('kind:llm') +
    (env ? `&env=${env}` : '') + (sys ? `&namespace=${encodeURIComponent(sys)}` : ''))).total;
const prodTotal = await llmTotal('', prodTop.id);
const testTotal = await llmTotal('test', testTop.id);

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
// LLM 链路已合并进统一链路页：命中数在 traces-hit-count 里（不再是旧页面的 .llm-stats）
await b.nav(B + '/?t=' + Date.now() + '#/llm/traces?win=24h'); await sleep(3000);
let s1 = '';
for (let i = 0; i < 30; i++) {
  s1 = String(await b.ev(`(document.querySelector('[data-testid="traces-hit-count"]')||{}).innerText||''`));
  if (/\d/.test(s1)) break;
  await sleep(300);
}
// traces-hit-count 的完整文案是「本次查询命中 12 条」，用包含判断（前缀是固定的一句说明）
chk(`prod 列表 = ${prodTotal} 条`, new RegExp(prodTotal + ' 条').test(s1), s1);

// 3) 切到 test → 数字变成 test 实例的（物理隔离）
// 已知问题（docs/archive/review/loops-10.md R10 风险）：切环境时 shell 会 reload 一次，
// 偶发首帧读不到系统作用域 → 命中数落到 0。这里最多重试一次切换；仍为 0 就算失败。
const switchEnv = async (v) => {
  await b.ev(`(()=>{const s=document.querySelector('.envpick select');s.value=${JSON.stringify(v)};
    s.dispatchEvent(new Event('change',{bubbles:true}));return 1})()`);
};
await switchEnv('test');
await sleep(3000);
// 切环境会 reload：页面首帧可能还拿不到系统作用域（shell 选中系统后会再 reload 一次）。
// 等到「系统选择器有值 且 命中数非 0」再断言；已知偶发读到 0，允许重试一次切换（见 loops-10 R10 风险）。
let s2 = '';
for (let attempt = 0; attempt < 2; attempt++) {
  for (let i = 0; i < 50; i++) {
    const st = await b.ev(`(()=>({hit:(document.querySelector('[data-testid="traces-hit-count"]')||{}).innerText||'',
      sys:document.querySelector('.nspick select')?.value||''}))()`);
    s2 = String(st.hit);
    if (st.sys && /\d+/.test(s2) && !/\b0 条/.test(s2)) break;
    await sleep(300);
  }
  if (!/\b0 条/.test(s2) && /\d+/.test(s2)) break;
  await switchEnv('test');
  await sleep(3000);
}
const envLs = await b.ev(`localStorage.getItem('obs:env')`);
chk('切到 test 后记住 obs:env=test', envLs === 'test', String(envLs));
// 这条只验「物理隔离」：切到 test 后数字必须变、且来自 test 实例。
// 精确条数由 gt-check / 各页面套件在各自环境里断言（写死数字会随环境重启漂）。
const testNum = Number((String(s2).match(/\d+/) || ['0'])[0]);
chk(`切到 test 后条数变化且非 0（${testNum} 条 ≠ prod ${prodTotal}）`,
  testNum > 0 && testNum !== prodTotal, s2);
const testSys = await b.ev(`localStorage.getItem('obs:namespace')||''`);
chk('切环境后系统作用域自动切到新环境的系统', !!testSys && testSys !== prodTop.id, `${prodTop.id} → ${testSys}`);
const reqs = await b.ev(`(performance.getEntriesByType('resource')||[]).map(e=>e.name).filter(u=>u.includes('/api/v1/'))`);
chk('切环境后请求带 env=test', reqs.some(u => /[?&]env=test/.test(u)), JSON.stringify(reqs.slice(-3)));

// 4) 切回 prod → 回到 prod 的数字（没有串）
await b.ev(`(()=>{const s=document.querySelector('.envpick select');s.value='prod';
  s.dispatchEvent(new Event('change',{bubbles:true}));return 1})()`);
await sleep(3400);
let s3 = '';
for (let i = 0; i < 40; i++) {
  s3 = String(await b.ev(`(document.querySelector('[data-testid="traces-hit-count"]')||{}).innerText||''`));
  if (/\d/.test(s3)) break;
  await sleep(300);
}
const selSysProd = String(await b.ev(`document.querySelector('.nspick select')?.value||''`));
const prodExpect = await llmTotal('', selSysProd);
chk(`切回 prod = 接口同系统条数（${prodExpect}）`, new RegExp(prodExpect + ' 条').test(s3), `${s3} sys=${selSysProd}`);

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length ? 1 : 0);
