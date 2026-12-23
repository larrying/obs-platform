// 命名空间维度 UI 回归：作用域选择器 / 强制单选 / 列 / 服务清单
import { start } from '../pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };

await b.call('browser_resize', { width: 1440, height: 900 });
await b.ev(`localStorage.removeItem('obs:namespace')`);
await b.nav(B + '/#/llm/traces?t=' + Date.now()); await sleep(3600);

// 1) 顶栏系统选择器：只能选具体系统（没有“全部系统”）
const sel = await b.ev(`(()=>{const s=document.querySelector('.nspick select');
  return s ? {opts:[...s.options].map(o=>o.textContent.trim()), val:s.value} : null})()`);
chk('顶栏有「命名空间」选择器', !!sel, '未找到 .nspick');
chk('命名空间是强制单选（没有“全部”选项）', !!sel && !sel.opts.some(o => /全部系统/.test(o)), JSON.stringify(sel?.opts));
chk('系统选项来自真实数据（S支付平台 / S动卡空间）',
  !!sel && sel.opts.some(o => /S支付平台/.test(o)) && sel.opts.some(o => /S动卡空间/.test(o)), JSON.stringify(sel?.opts));
chk('系统参数是 ASCII id（不是中文）', !!sel && /^ns_[0-9a-f]{10}$/.test(sel.val), JSON.stringify(sel?.val));
chk('默认已选中一个系统', !!sel && !!sel.val, JSON.stringify(sel?.val));

// 2) 列表数字 = 该系统的数字（不是两系统相加）
const rows = await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
// 不写死 12：先问接口该系统的真实条数，再和列表行数对齐（数字必须来自同一口径）
const sysVal = await b.ev(`document.querySelector('.nspick select')?.value || ''`);
const total = await (await fetch(`${B}/api/v1/apm/traces?from=6h&limit=1&namespace=${encodeURIComponent(sysVal)}`)).json().then(j => j.total).catch(() => -1);
chk(`列表只显示当前系统的链路（接口 ${total} 行）`, rows === total && total > 0, `${rows} 行 vs 接口 ${total}`);

// 3) 分面里不再出现「系统」分组（避免和全局作用域打架）
const facetTitles = await b.ev(`[...document.querySelectorAll('.facet-group h5')].map(h=>h.innerText.trim())`);
chk('分面里没有旧「系统」分组', !facetTitles.some(t => /^系统/.test(t)), JSON.stringify(facetTitles));

// 4) 切换系统 → 数字随之变化
await b.ev(`(()=>{const s=document.querySelector('.nspick select');
  const o=[...s.options].find(o=>/S动卡空间/.test(o.textContent)); s.value=o.value;
  s.dispatchEvent(new Event('change',{bubbles:true})); return 1})()`);
await sleep(3600);
const rows2 = await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
const sysVal2 = await b.ev(`document.querySelector('.nspick select')?.value || ''`);
const total2 = await (await fetch(`${B}/api/v1/apm/traces?from=6h&limit=1&namespace=${encodeURIComponent(sysVal2)}`)).json().then(j => j.total).catch(() => -1);
chk(`切到另一系统后行数 = 该接口条数（${total2}）`, rows2 === total2 && total2 > 0 && total2 !== total, `${rows2} 行 vs 接口 ${total2}（原系统 ${total}）`);

// 5) 服务清单只列该系统下的服务
await b.nav(B + '/#/llm/apps'); await sleep(3000);
const app = await b.ev(`(()=>{const hs=[...document.querySelectorAll('.tbl thead th')].map(x=>x.innerText.trim());
  return {cols:hs, rows:[...document.querySelectorAll('.tbl tbody tr')].map(tr=>tr.innerText.replace(/\\t/g,' ').trim())}})()`);
chk('服务清单有「命名空间」列', app.cols.some(c => /^命名空间/.test(c)), JSON.stringify(app.cols));
chk('服务清单只剩当前系统的服务', app.rows.length === 1 && app.rows[0].includes('search-bot'), JSON.stringify(app.rows));

// 6) 系统列值只可能是真实系统名
const sysCells = await b.ev(`(()=>{const hs=[...document.querySelectorAll('.tbl thead th')];
  const i=hs.findIndex(h=>/^命名空间/.test(h.innerText)); if(i<0) return [];
  return [...document.querySelectorAll('.tbl tbody tr')].map(tr=>tr.children[i]?.innerText.trim()).filter(Boolean)})()`);
chk('系统列取值合法', sysCells.length > 0 && sysCells.every(v => v === 'S支付平台' || v === 'S动卡空间'), JSON.stringify(sysCells));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length ? 1 : 0);
