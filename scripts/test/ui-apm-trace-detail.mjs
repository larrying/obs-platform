// APM 链路详情回归：瀑布/统计/火焰/拓扑/评估/评论/线程视图、URL 深链、span 面板与 404。
import { start } from '../pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const open = async (path, wait = 1500) => { await b.nav(`${B}/?t=${Date.now()}#${path}`); await sleep(wait); };
const api = p => b.ev(`fetch(${JSON.stringify(B + p)}).then(r=>r.json())`);

await open('/apm/services');
const list = await api('/api/v1/apm/traces?from=6h&limit=5');
const tid = list.traces?.[0]?.trace_id || '';
if (!tid) { console.log('FAIL 实例里没有链路数据'); b.close(); process.exit(1); }
const detail = await api('/api/v1/apm/traces/' + encodeURIComponent(tid));
const sid = detail.spans?.[0]?.span_id || '';

await open('/apm/traces/' + encodeURIComponent(tid), 1800);
const base = await b.ev(`({hash:location.hash, tabs:[...document.querySelectorAll('.tabs button')].map(x=>x.innerText.replace(/\\d+$/,'').trim()), title:document.querySelector('.ph-title')?.innerText||'', wf:document.querySelectorAll('.wf-row, [data-span-id]').length})`);
chk('链路详情路径/标题/视图 Tab 渲染', /#\/apm\/traces\//.test(base.hash) && base.tabs.some(t => t.includes('瀑布')) && base.tabs.some(t => t.includes('线程')) && base.wf >= 1, JSON.stringify(base).slice(0, 300));

// 首屏按需请求 summary/spans/highlights，而不是整包旧详情接口
const netText = String((await b.call('browser_network_requests', {})).text || '');
chk('Trace Detail 首屏走 /summary + /spans + /highlights 按需接口',
  /\/summary/.test(netText) && /\/spans(\?|\s)/.test(netText) && /\/highlights/.test(netText), netText.slice(0, 300));

// URL view 深链
for (const v of ['stats', 'flame', 'graph', 'evals', 'comments']) {
  await open(`/apm/traces/${encodeURIComponent(tid)}?view=${v}`);
  const st = await b.ev(`({hash:location.hash, body:document.body.innerText, tabsOn:document.querySelector('.tab.on')?.innerText||''})`);
  chk(`?view=${v} 深链可还原`, st.hash.includes('view=' + v) && st.body.length > 80, st.hash);
}

// 线程视图：AI 链路展示线程 span，非 AI 链路给空态
await open(`/apm/traces/${encodeURIComponent(tid)}?view=thread`);
await sleep(900);
const th = await b.ev(`({hash:location.hash, items:document.querySelectorAll('[data-testid^="thread-span-"]').length, empty:!!document.querySelector('.empty'), body:document.querySelector('[data-testid="trace-thread-view"]')?.innerText||''})`);
chk('?view=thread 线程视图渲染或给出 AI span 空态', th.hash.includes('view=thread') && (th.items > 0 || /没有 AI|线程/.test(th.body) || th.empty), JSON.stringify(th));

// span 深链与侧栏 tab
if (sid) {
  await open(`/apm/traces/${encodeURIComponent(tid)}?span=${encodeURIComponent(sid)}&spanTab=attributes`, 1600);
  const sp = await b.ev(`({hash:location.hash, detail:document.querySelector('.trace-detail-pane')?.innerText||'', hasId:document.querySelector('.trace-detail-pane')?.innerText.includes(${JSON.stringify(sid)})})`);
  chk('spanId 深链选中 span 且 spanTab=attributes 还原', sp.hash.includes('span=' + encodeURIComponent(sid)) && sp.hash.includes('spanTab=attributes') && /属性/.test(sp.detail) && sp.detail.includes(detail.spans[0].name), JSON.stringify(sp).slice(0, 280));
  await open(`/apm/traces/${encodeURIComponent(tid)}?spanId=${encodeURIComponent(sid)}`, 1500);
  const sp2 = await b.ev(`document.querySelector('.trace-detail-pane')?.innerText.includes(${JSON.stringify(sid)})`);
  chk('?spanId= 参数兼容异常详情跳转', sp2 === true);
}

// 404 错误态
await open('/apm/traces/no-such-trace-id');
await sleep(900);
const nf = await b.ev(`({body:document.body.innerText, empty:!!document.querySelector('.empty'), back:!!document.querySelector('.empty button')})`);
chk('不存在的链路给出 404 错误态和返回按钮', /不存在|加载失败|找不到/.test(nf.body) && nf.back, JSON.stringify(nf).slice(0, 200));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length ? 1 : 0);
