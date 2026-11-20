// 业务系统（system）维度 UI 回归：分面 / 筛选 / 列 / 应用清单
import { start } from './pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };

// 1) 链路页分面里有「系统」，且 12 / 8
await b.nav(B + '/#/traces'); await sleep(2600);
const facet = await b.ev(`(()=>{const groups=[...document.querySelectorAll('.facet-group')];
  const g=groups.find(x=>/系统/.test(x.querySelector('h5')?.innerText||''));
  if(!g) return null;
  return [...g.querySelectorAll('.facet-row')].map(r=>r.innerText.replace(/\\s+/g,' ').trim())})()`);
chk('链路页分面有「系统」分组', !!facet, '未找到系统分组');
chk('系统分面值 = S支付平台 12 / S动卡空间 8',
  !!facet && facet.some(t => /S支付平台\s+12/.test(t)) && facet.some(t => /S动卡空间\s+8/.test(t)),
  JSON.stringify(facet));

// 2) 点系统分面 → 列表收窄到 12 条，URL 带 system:
await b.ev(`(()=>{const groups=[...document.querySelectorAll('.facet-group')];
  const g=groups.find(x=>/系统/.test(x.querySelector('h5')?.innerText||''));
  const row=[...g.querySelectorAll('.facet-row')].find(r=>/S支付平台/.test(r.innerText));
  row&&row.click(); return 1})()`);
await sleep(2400);
const st = await b.ev(`({hash: location.hash, rows: document.querySelectorAll('.tbl tbody tr').length,
  total: (document.querySelector('.title-row .dim, .title-actions .dim')||{}).innerText||''})`);
chk('点系统分面后 URL 带 system:', /system(%3A|:)/.test(st.hash), st.hash);
chk('点系统分面后列表 = 12 行', st.rows === 12, `${st.rows} 行`);

// 3) LLM 链路：有「系统」列且值正确
await b.nav(B + '/#/llm/traces'); await sleep(2600);
const cols = await b.ev(`[...document.querySelectorAll('.tbl thead th')].map(x=>x.innerText.trim())`);
chk('LLM 链路有「系统」列', cols.some(c => /^系统/.test(c)), JSON.stringify(cols));
const sysCells = await b.ev(`(()=>{const hs=[...document.querySelectorAll('.tbl thead th')];
  const i=hs.findIndex(h=>/^系统/.test(h.innerText)); if(i<0) return [];
  return [...document.querySelectorAll('.tbl tbody tr')].slice(0,20).map(tr=>tr.children[i]?.innerText.trim()).filter(Boolean)})()`);
chk('系统列值只取 S支付平台/S动卡空间', sysCells.length > 0 && sysCells.every(v => v === 'S支付平台' || v === 'S动卡空间'),
  JSON.stringify([...new Set(sysCells)]));

// 4) 应用清单：系统列 + 两行
await b.nav(B + '/#/llm/apps'); await sleep(2400);
const app = await b.ev(`(()=>{const hs=[...document.querySelectorAll('.tbl thead th')].map(x=>x.innerText.trim());
  return {cols: hs, rows: [...document.querySelectorAll('.tbl tbody tr')].map(tr=>tr.innerText.replace(/\\t/g,' ').trim())}})()`);
chk('应用清单有「系统」列', app.cols.some(c => /^系统/.test(c)), JSON.stringify(app.cols));
chk('应用清单按系统分行（各 1 行）',
  app.rows.length === 2 && app.rows.some(r => /S支付平台/.test(r)) && app.rows.some(r => /S动卡空间/.test(r)),
  JSON.stringify(app.rows));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length ? 1 : 0);
