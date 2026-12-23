// APM Exceptions 回归：/apm/exceptions 列表/过滤/详情/前后导航/404，旧 /problems 页面已清理。
import { start } from '../pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const open = async (path, wait = 1800) => { await b.nav(`${B}/?t=${Date.now()}#${path}`); await sleep(wait); };
const api = p => b.ev(`fetch(${JSON.stringify(p)}).then(r=>r.json())`);
const apiPost = (p, body) => b.ev(`fetch(${JSON.stringify(B + p)}, {method:'POST',headers:{'Content-Type':'application/json'},body:${JSON.stringify(JSON.stringify(body))}}).then(r=>r.json())`);

await open('/apm/exceptions');
const list = await apiPost('/api/v1/apm/exceptions/list', { from: '6h', limit: 50 });
const page = await b.ev(`({ok:!!document.querySelector('[data-testid="apm-exceptions-page"]'), rows:document.querySelectorAll('[data-testid="exceptions-table"] tbody tr').length, empty:!!document.querySelector('.empty'), btns:[...document.querySelectorAll('.empty button')].map(x=>x.innerText.trim())})`);
chk('异常页位于 /apm/exceptions', page.ok === true);
chk('异常列表口径与接口一致（有数据时行数>0，无数据时可操作空态）',
  (list.items?.length > 0 ? page.rows > 0 : page.empty && page.btns.length >= 1),
  JSON.stringify({ api: list.total, page }));

// 搜索无结果空态
await b.ev(`(()=>{const el=document.querySelector('[data-testid="exceptions-search"]');const set=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;set.call(el,'no-such-exception-zz');el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
await sleep(900);
const searchState = await b.ev(`({hash:location.hash, rows:document.querySelectorAll('[data-testid="exceptions-table"] tbody tr').length, empty:!!document.querySelector('.empty'), text:document.querySelector('.empty')?.innerText||''})`);
chk('异常搜索写 URL 且无结果空态明确', /q=no-such-exception-zz/.test(searchState.hash) && searchState.rows === 0 && searchState.empty, JSON.stringify(searchState).slice(0, 260));

if (list.items?.length > 0) {
  const g = list.items[0];
  await open('/apm/exceptions');
  await sleep(800);
  const expected = await b.ev(`fetch(${JSON.stringify(B + '/api/v1/apm/exceptions/groups/' + encodeURIComponent(g.group_id) + (g.error_id ? '?errorId=' + encodeURIComponent(g.error_id) : ''))}).then(r=>r.json())`);
  const clicked = await b.ev(`(()=>{const tr=document.querySelector('[data-testid="exceptions-table"] tbody tr');if(!tr)return false;tr.click();return true;})()`);
  await sleep(1500);
  const detail = await b.ev(`(()=>({
    url:location.hash, ok:!!document.querySelector('[data-testid="apm-exception-detail-page"]'),
    attrs:document.querySelectorAll('[data-testid="exception-attributes"] tbody tr').length,
    stack:(document.querySelector('[data-testid="exception-stacktrace"]')?.innerText||'').trim(),
    events:document.querySelectorAll('[data-testid="exception-events"] tbody tr').length,
    resourceCard:!!document.querySelector('[data-testid="exception-resource-attrs"]'),
    traceButton:!!document.querySelector('[data-testid="exception-open-trace"]'),
  }))()`);
  const expectAttrN = Object.keys(expected.attributes || {}).length;
  const expectStack = String(expected.stack_trace || '').trim();
  const stackOk = expectStack ? detail.stack.includes(expectStack.split('\n')[0]) : /没有堆栈|未提供/.test(detail.stack);
  chk('点击异常行进入 /apm/exceptions/:groupId 详情', clicked && detail.ok && detail.url.includes('/apm/exceptions/'), JSON.stringify(detail).slice(0, 260));
  chk('异常详情属性数与接口一致、堆栈区真实反映事件、关联链路按钮存在',
    detail.attrs === expectAttrN && stackOk && detail.resourceCard && detail.traceButton, JSON.stringify({ detail, expectAttrN, expectStack: expectStack.slice(0, 40) }).slice(0, 260));
  chk('异常详情展示 events（当接口返回事件时）', (expected.events?.length || 0) === 0 ? detail.events === 0 : detail.events === expected.events.length, JSON.stringify({ apiEvents: expected.events?.length || 0, uiEvents: detail.events }));
  if (detail.traceButton) {
    await b.ev(`document.querySelector('[data-testid="exception-open-trace"]')?.click()`); await sleep(1600);
    const h = String(await b.ev('location.hash'));
    chk('异常详情可跳转关联链路（/apm/traces/:traceId?span=...）', /#\/apm\/traces\//.test(h), h);
  }
  // 直接打开 group + errorId 深链
  const errorId = g.error_id || '';
  await open(`/apm/exceptions/${encodeURIComponent(g.group_id)}${errorId ? '?errorId=' + encodeURIComponent(errorId) : ''}`);
  await sleep(1200);
  const deep = await b.ev(`({ok:!!document.querySelector('[data-testid="apm-exception-detail-page"]'), body:document.body.innerText})`);
  chk('异常详情 URL 深链可还原', deep.ok && deep.body.includes(g.exception_type), deep.body.slice(0, 160));
} else {
  chk('异常详情深链（当前实例无异常数据，跳过分组详情）', true, 'empty seed');
}

// 不存在的 group 明确 404 提示
await open('/apm/exceptions/no-such-group');
await sleep(1200);
const notFound = await b.ev(`({err:!!document.querySelector('.err-state,.error-state'), body:document.body.innerText})`);
chk('不存在的异常分组给出错误态', notFound.err || /404|不存在|找不到/.test(notFound.body), notFound.body.slice(0, 160));

// 排序 / 标签过滤写 URL + 键盘可用
await open('/apm/exceptions?sort=count&order=asc');
await sleep(700);
const sortState = await b.ev(`({sort:document.querySelector('[data-testid="exceptions-sort"]')?.value, order:document.querySelector('[data-testid="exceptions-sort-order"]')?.innerText||'', hash:location.hash})`);
chk('异常排序控件恢复 URL 状态', sortState.sort === 'count' && /升序/.test(sortState.order) && /order=asc/.test(sortState.hash), JSON.stringify(sortState));
await open('/apm/exceptions');
await b.ev(`(()=>{const el=document.querySelector('[data-testid="exceptions-search"]');el?.focus();return 1})()`);
await b.call('browser_press_key', { key: 'Tab' });
const focused1 = await b.ev(`document.activeElement?.getAttribute('data-testid') || ''`);
chk('异常页键盘 Tab 可移动到下一个筛选控件', focused1 !== '' && focused1 !== 'exceptions-search', focused1);
await open('/apm/exceptions?tags=api');
await sleep(700);
const tagState = await b.ev(`({tags:document.querySelector('[data-testid="exceptions-tags-filter"]')?.value||'', hash:location.hash})`);
chk('异常标签过滤控件恢复 URL 状态', tagState.tags === 'api' && /tags=api/.test(tagState.hash), JSON.stringify(tagState));

// 旧 /problems 页面不再可达
await open('/problems'); await sleep(900);
const old = await b.ev(`({body:document.body.innerText, hash:location.hash})`);
chk('旧 /problems 页面已清理（页面不存在）', /页面不存在/.test(old.body), JSON.stringify(old).slice(0, 160));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length ? 1 : 0);
