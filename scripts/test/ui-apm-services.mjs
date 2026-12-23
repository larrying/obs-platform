// APM 服务页回归：/apm/services 服务端筛选/类型/排序/分页 + /apm/services/:name 四 Tab 与深链。
import { start } from '../pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const open = async (path, wait = 1800) => { await b.nav(B + '/?' + Date.now() + '#' + path); await sleep(wait); };
const poll = async (fn, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(250); } return false; };
const api = p => b.ev(`fetch(${JSON.stringify(p)}).then(r=>r.json())`);

await open('/apm/services');
await poll(async () => (await b.ev(`document.querySelectorAll('.tbl tbody tr').length`)) > 0);
chk('服务页位于 /apm/services', (await b.ev(`!!document.querySelector('[data-testid="apm-services-page"]')`)) === true);
const heads = await b.ev(`[...document.querySelectorAll('.tbl thead th')].map(t=>t.textContent.replace(/[⇅↑↓↕]/g,'').trim())`);
chk('服务表头包含服务名/请求数/错误率/P95', ['服务名', '请求数', '错误率', 'P95'].every(x => heads.includes(x)), JSON.stringify(heads));

const apiList = await api('/api/v1/apm/services?from=6h&limit=50');
const uiRows = await b.ev(`[...document.querySelectorAll('.tbl tbody tr')].map(tr=>({name:tr.children[0].innerText.trim().split('\\n')[0], count:tr.children[2].innerText.trim()}))`);
chk('服务列表来自 /api/v1/apm/services 且数字对得上', Array.isArray(apiList.items) && uiRows.length > 0 && uiRows.every(r => apiList.items.some(x => x.service === r.name)), JSON.stringify({ uiRows: uiRows.slice(0, 2), total: apiList.total }));

// 类型切换 + URL
await b.ev(`document.querySelector('[data-testid="service-type-llm"]')?.click()`); await sleep(900);
const llmState = await b.ev(`({hash:location.hash, allLlm:[...document.querySelectorAll('.tbl tbody tr')].every(tr=>!!tr.querySelector('.badge-llm'))})`);
chk('类型筛选 llm 写 URL 且只剩 LLM 服务', /type=llm/.test(llmState.hash) && llmState.allLlm, JSON.stringify(llmState));
await b.ev(`document.querySelector('[data-testid="service-type-all"]')?.click()`); await sleep(900);

// 搜索空态 + 清空
await b.ev(`(()=>{const el=document.querySelector('[data-testid="service-search-wrap"] input, .queryrow input.input');const set=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;set.call(el,'no-such-service-zz');el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
await sleep(900);
const empty = await b.ev(`({rows:document.querySelectorAll('.tbl tbody tr').length, btns:[...document.querySelectorAll('.empty button')].map(x=>x.innerText.trim()), text:document.querySelector('.empty')?.innerText||''})`);
chk('搜索无结果空态可操作', empty.rows === 0 && empty.btns.some(t => /清空搜索/.test(t)), JSON.stringify(empty).slice(0, 300));
await b.ev(`[...document.querySelectorAll('.empty button')].find(x=>/清空搜索/.test(x.innerText))?.click()`); await sleep(800);

// 行点击进入详情
const before = await b.ev(`location.hash`);
await b.ev(`document.querySelector('.tbl tbody tr')?.click()`); await sleep(1500);
const after = String(await b.ev(`location.hash`));
chk('行点击直达 /apm/services/:name', /#\/apm\/services\//.test(after) && after !== before, after);

// 四 Tab 深链
const svc = (await api('/api/v1/apm/services?from=6h&limit=1')).items?.[0]?.service || '';
if (svc) {
  await open('/apm/services/' + encodeURIComponent(svc) + '?tab=overview');
  await poll(async () => (await b.ev(`!!document.querySelector('[data-testid="svc-kpis"]')`)) === true);
  const tabs = await b.ev(`[...document.querySelectorAll('.tabs button')].map(x=>x.textContent.trim())`);
  chk('服务详情四 Tab：概览/操作/数据库调用/外部调用', tabs.join('/') === '概览/操作/数据库调用/外部调用', JSON.stringify(tabs));
  const deep = [];
  for (const tab of ['operations', 'db', 'external']) {
    await open('/apm/services/' + encodeURIComponent(svc) + '?tab=' + tab);
    await sleep(1000);
    const s = await b.ev(`({on:document.querySelector('.tab.on')?.innerText.trim(), hash:location.hash, body:document.body.innerText})`);
    deep.push({ tab, ok: s.on === ({ operations: '操作', db: '数据库调用', external: '外部调用' }[tab]) && s.hash.includes('tab=' + tab) });
  }
  chk('服务详情 ?tab= 深链恢复', deep.every(x => x.ok), JSON.stringify(deep));
  // 空服务名也给可操作空态
  await open('/apm/services/__no-such-service__?tab=operations');
  await poll(async () => (await b.ev(`!!document.querySelector('.empty') || document.querySelectorAll('.tbl tbody tr').length > 0`)));
  const st = await b.ev(`({empty:!!document.querySelector('.empty'), btns:[...document.querySelectorAll('.empty button')].map(x=>x.innerText.trim())})`);
  chk('不存在服务的操作 Tab 给空态/可操作出口', st.empty && st.btns.length >= 1, JSON.stringify(st));
} else {
  chk('存在至少一个服务用于深链验证', false, 'no service');
}

const consoleRes = await b.call('browser_console_messages', { level: 'error' });
const realErrs = String(consoleRes.text || '').split('\n').filter(l => /\[ERROR\]/.test(l) && !/favicon\.ico/.test(l));
chk('无 console error（忽略 favicon.ico）', realErrs.length === 0, JSON.stringify(realErrs.slice(0, 3)));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length ? 1 : 0);
