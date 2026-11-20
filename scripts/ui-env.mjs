// 多环境门户 UI 回归：环境切换器 = 换数据源（不是过滤）
// 前置：scripts/env-check.sh KEEP=1（起 dev:18790 + portal:18791）
import { start } from './pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18791').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };

await b.call('browser_resize', { width: 1440, height: 900 });
await b.ev(`localStorage.removeItem('obs:env')`);
await b.nav(B + '/#/?t=' + Date.now()); await sleep(2800);

// 1) 顶栏有环境选择器，且三个环境都在（test 不可达）
const sel = await b.ev(`(()=>{const s=document.querySelector('.envpick select');
  return s ? {opts:[...s.options].map(o=>o.textContent.trim()), cur:s.value, disabled:[...s.options].filter(o=>o.disabled).map(o=>o.textContent.trim())} : null})()`);
chk('顶栏有「环境」选择器', !!sel, '未找到 .envpick');
chk('列出 prod/dev/test 三个环境', !!sel && sel.opts.some(o => /prod/.test(o)) && sel.opts.some(o => /dev/.test(o)) && sel.opts.some(o => /test/.test(o)), JSON.stringify(sel));
chk('不可达环境被禁用并标注', !!sel && sel.disabled.some(o => /test（不可达）/.test(o)), JSON.stringify(sel?.disabled));

// 2) 切到 dev → 写入 localStorage 并按 env 重新拉数
await b.ev(`(()=>{const s=document.querySelector('.envpick select');s.value='dev';
  s.dispatchEvent(new Event('change',{bubbles:true}));return 1})()`);
await sleep(3000);
const env = await b.ev(`localStorage.getItem('obs:env')`);
chk('切到 dev 后记住 obs:env=dev', env === 'dev', String(env));

// 3) 数据真的来自 dev（dev=23，prod=0）
await b.nav(B + '/#/llm/traces'); await sleep(2800);
const stats = await b.ev(`document.querySelector('.llm-stats')?.innerText.replace(/\\s+/g,' ')||''`);
chk('切到 dev 后列表显示 dev 的 23 条', /^23 条/.test(stats), stats);

// 4) 请求确实带 env=dev（不是前端过滤）
const reqs = await b.ev(`(window.performance.getEntriesByType('resource')||[]).map(e=>e.name).filter(u=>u.includes('/api/v1/'))`);
chk('API 请求带 env=dev', reqs.some(u => /[?&]env=dev/.test(u)), JSON.stringify(reqs.slice(-3)));

// 5) 切回 prod → 本地 0 条（物理隔离，不会串环境）
await b.ev(`(()=>{const s=document.querySelector('.envpick select');s.value='prod';
  s.dispatchEvent(new Event('change',{bubbles:true}));return 1})()`);
await sleep(3000);
const stats2 = await b.ev(`document.querySelector('.llm-stats')?.innerText.replace(/\\s+/g,' ')||document.body.innerText.match(/0 条/)?.[0]||''`);
chk('切回 prod 后看不到 dev 的 23 条', !/^23 条/.test(stats2), stats2);

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length ? 1 : 0);
