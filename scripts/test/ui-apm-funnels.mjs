// APM Funnels 回归：列表/新建/详情/步骤校验/自动保存/分析/版本冲突/删除。
import { start } from '../pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const open = async (path, wait = 1600) => { await b.nav(`${B}/?t=${Date.now()}#${path}`); await sleep(wait); };
const apiPost = (p, body) => b.ev(`fetch(${JSON.stringify(B + p)}, {method:'POST',headers:{'Content-Type':'application/json'},body:${JSON.stringify(JSON.stringify(body))}}).then(r=>r.json())`);
const setInput = async (sel, val) => b.ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return false;const proto=el.tagName==='SELECT'?window.HTMLSelectElement.prototype:window.HTMLInputElement.prototype;const set=Object.getOwnPropertyDescriptor(proto,'value').set;set.call(el,${JSON.stringify(val)});el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));return true;})()`);

const spans = await apiPost('/api/v1/query', { signal: 'traces', from: 1, to: 2, requestType: 'rows', limit: 1 }).catch(() => null);
const demo = (await b.ev(`fetch('${B}/api/v1/apm/traces?from=6h&limit=1').then(r=>r.json())`)) || {};
const tid = demo.traces?.[0]?.trace_id || '';
let traceSpans = [];
if (tid) traceSpans = (await b.ev(`fetch('${B}/api/v1/apm/traces/${encodeURIComponent(tid)}/spans?limit=50').then(r=>r.json())`)).spans || [];
const a = traceSpans.find(s => /^ticket-svc|risk-engine|promo-svc/.test(s.service)) || traceSpans[0] || {};
const b2 = traceSpans.find(s => s.span_id !== a.span_id && s.start_ms >= a.start_ms) || traceSpans[1] || {};

await open('/apm/traces/funnels');
const listOk = await b.ev(`!!document.querySelector('[data-testid="apm-funnels-page"]')`);
chk('漏斗列表位于 /apm/traces/funnels 且在链路模块 Tab 内', listOk && (await b.ev(`!!document.querySelector('[data-testid="apm-traces-tabs"]')`)));

// 列表排序写 URL
await setInput('[data-testid="funnels-sort"]', 'name');
await sleep(600);
const sortHash = String(await b.ev('location.hash'));
chk('漏斗列表排序写 URL', /sort=name/.test(sortHash), sortHash);
await setInput('[data-testid="funnels-sort"]', 'updated_at');
await sleep(400);

const fname = 'E2E Funnel ' + Date.now();
await setInput('[data-testid="funnel-new-name"]', fname);
await b.ev(`document.querySelector('[data-testid="funnel-new-submit"]')?.click()`); await sleep(1500);
const url1 = String(await b.ev('location.hash'));
chk('新建漏斗后进入详情页', /#\/apm\/traces\/funnels\/fn_/.test(url1), url1);
chk('空步骤默认两步占位', (await b.ev(`document.querySelectorAll('[data-testid^="apm-funnel-step-"]').length`)) === 2);

// 填两步并保存（只针对有真实 span 的实例；否则仍校验校验错误路径）
await setInput('[data-testid="funnel-step-0-name"]', '入口');
await setInput('[data-testid="funnel-step-0-service"]', String(a.service || 'ticket-svc'));
await setInput('[data-testid="funnel-step-0-span"]', String(a.name || 'agent.run'));
await setInput('[data-testid="funnel-step-1-name"]', '下一步');
await setInput('[data-testid="funnel-step-1-service"]', String(b2.service || 'ticket-svc'));
await setInput('[data-testid="funnel-step-1-span"]', String(b2.name || 'llm.chat'));
await setInput('[data-testid="funnel-step-0-pointer"]', 'end');
await sleep(1300); // 自动保存 debounce
const saved = await b.ev(`({saved:document.body.innerText.includes('已保存'), version:document.body.innerText.match(/版本 v(\\d+)/)?.[1]})`);
chk('步骤编辑后自动保存（版本递增）', saved.saved && Number(saved.version) >= 2, JSON.stringify(saved));

// 结构化过滤条件行
await b.ev(`document.querySelector('[data-testid="funnel-step-0-filter-add"]')?.click()`); await sleep(300);
const filterRow = await b.ev(`({rows:document.querySelectorAll('[data-testid^="funnel-step-0-filter-"]').length, key:!!document.querySelector('[data-testid="funnel-step-0-filter-key-0"]'), op:!!document.querySelector('[data-testid="funnel-step-0-filter-op-0"]'), val:!!document.querySelector('[data-testid="funnel-step-0-filter-value-0"]')})`);
chk('漏斗步骤支持结构化过滤条件行（key/op/value）', filterRow.key && filterRow.op && filterRow.val, JSON.stringify(filterRow));
await b.ev(`document.querySelector('[data-testid="funnel-step-0-filter-remove-0"]')?.click()`); await sleep(350);
// 重命名/描述保存
const newName = fname + ' Renamed';
await setInput('[data-testid="funnel-meta-name"]', newName);
await setInput('[data-testid="funnel-meta-description"]', 'E2E description');
await b.ev(`document.querySelector('[data-testid="funnel-meta-save"]')?.click()`); await sleep(1200);
const meta = await b.ev(`({title:document.querySelector('.sg-title')?.innerText||'', hash:location.hash})`);
chk('漏斗详情可重命名/编辑描述并保存', meta.title.includes('Renamed'), JSON.stringify(meta));

// 显式保存 + 分析结果
await b.ev(`document.querySelector('[data-testid="funnel-save"]')?.click()`); await sleep(1600);
const result = await b.ev(`({steps:document.querySelectorAll('[data-testid="funnel-step-results"] tbody tr, [data-testid="funnel-results"] .tbl tbody tr').length, html:document.querySelector('[data-testid="funnel-results"]')?.innerText||''})`);
chk('分析结果渲染步骤指标', result.steps >= 2 && /进入漏斗/.test(result.html), JSON.stringify(result).slice(0, 220));

// 步骤校验：单步/重复（通过 API 验证 UI 错误路径由后端共享） + 版本冲突
const fid = url1.split('/').pop();
const bad = await b.ev(`fetch('${B}/api/v1/apm/funnels/${encodeURIComponent(fid)}/steps',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({steps:[{service_name:'a',span_name:'b'}]})}).then(async r=>({status:r.status,body:await r.text()}))`);
chk('步骤校验最少 2 步返回 400', bad.status === 400, JSON.stringify(bad).slice(0, 160));
const stale = await b.ev(`fetch('${B}/api/v1/apm/funnels/${encodeURIComponent(fid)}/steps',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({version:1,steps:[{service_name:'a',span_name:'b'},{service_name:'a',span_name:'c'}]})}).then(async r=>({status:r.status,body:await r.text()}))`);
chk('旧版本更新返回 409 且带 current_version', stale.status === 409 && /current_version/.test(stale.body), JSON.stringify(stale).slice(0, 160));

// 390px 窄屏：漏斗详情双栏自动堆叠、无横向溢出
await b.call('browser_resize', { width: 390, height: 844 });
await sleep(500);
const mobile = await b.ev(`({sw:document.documentElement.scrollWidth, iw:window.innerWidth, grid:getComputedStyle(document.querySelector('.pad')||document.body).gridTemplateColumns})`);
chk('390px 漏斗详情无横向溢出', mobile.sw <= mobile.iw + 2, JSON.stringify(mobile));
await b.call('browser_resize', { width: 1440, height: 900 });
await sleep(300);

// 返回列表可搜索到
await open('/apm/traces/funnels');
await sleep(1200);
const found = await b.ev(`document.body.innerText.includes(${JSON.stringify(fname + ' Renamed')})`);
chk('新建漏斗出现在列表', found);
// 删除（确认弹窗改为接受 confirm）
await open('/apm/traces/funnels/' + fid); await sleep(1200);
await b.ev(`window.confirm = () => true`);
await b.ev(`document.querySelector('[data-testid="funnel-delete"]')?.click()`); await sleep(1800);
const back = String(await b.ev('location.hash'));
chk('删除漏斗后回到列表', /#\/apm\/traces\/funnels$/.test(back), back);

const badRes = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - badRes.length}/${res.length} passed`);
b.close(); process.exit(badRes.length ? 1 : 0);
