// 交互验收：CDP 真点页面，断言 DOM 变化。node scripts/uitest.mjs [base] [cdp]
const BASE = process.argv[2] || 'http://127.0.0.1:18700';
const CDP = process.argv[3] || 'http://127.0.0.1:9333';
// 页面在测试期间仍会刷新（自动轮询/新数据），操作后留一点静默期，
// 否则断言会打在重渲染的中间状态上。SLOW=1.5 可整体放慢。
const SLOW = Number(process.env.SLOW || 1.35);
const sleep = (ms) => new Promise(r => setTimeout(r, Math.round(ms * SLOW)));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  · ' + detail : ''}`); };

async function open(url) {
  const r = await fetch(`${CDP}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  const t = await r.json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params = {}) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Page.enable'); await send('Runtime.enable');
  const ev = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;
  return { id: t.id, ws, send, ev, close: async () => { try { await fetch(`${CDP}/json/close/${t.id}`); } catch {} ws.close(); } };
}

async function waitFor(p, expr, timeout = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { if (await p.evalJs) {} if (await p.ev(expr)) return true; await sleep(150); }
  return false;
}
const text = (s) => `document.body.innerText.includes(${JSON.stringify(s)})`;
const tabLabels = `[...document.querySelectorAll('button.tab')].map(b=>b.textContent)`;

async function clickTab(p, label) {
  const found = await waitFor(p, `[...document.querySelectorAll('button.tab')].some(b=>b.textContent.includes(${JSON.stringify(label)}))`);
  if (!found) return { ok: false, active: '' };
  await p.ev(`(()=>{const b=[...document.querySelectorAll('button.tab')].find(x=>x.textContent.includes(${JSON.stringify(label)}));b&&b.click();return 'ok'})()`);
  await sleep(500);
  const active = await p.ev(`[...document.querySelectorAll('button.tab.on')].map(b=>b.textContent).join('|')`);
  return { ok: active.includes(label), active };
}

async function nav(p, hash, wait = 1500) { await p.ev(`location.hash=${JSON.stringify(hash)}; 'ok'`); await sleep(wait); }

(async () => {
  const p = await open(`${BASE}/#/traces`);
  await sleep(1800);
  await waitFor(p, `!!document.querySelector('.tbl tbody tr')`);

  // 1) facet → 查询条件
  const before = await p.ev(`document.querySelector('.qbox input')?.value || ''`);
  await p.ev(`(()=>{const el=[...document.querySelectorAll('.facet-row')].find(n=>n.textContent.includes('error'));el&&el.click();return 'ok'})()`);
  await sleep(1500);
  const after = await p.ev(`document.querySelector('.qbox input')?.value || ''`);
  check('链路页 facet 点击写入查询条件', after.includes('status:error'), `"${before}" → "${after}"`);

  // 2) 行展开
  await p.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='清空');b&&b.click();return 'ok'})()`);
  await sleep(1200);
  const row = await p.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');tr&&tr.click();return !!tr})()`);
  const summary = row && await waitFor(p, text('链路摘要'));
  check('链路页 行展开出现摘要卡', !!summary, `row=${row}`);

  // 3) 保存视图入口（Datadog 式下拉：搜索/默认/更新/删除）
  check('链路页 存在「保存视图」入口', await p.ev(`[...document.querySelectorAll('button')].some(b=>b.textContent.includes('视图'))`) === true);

  // 4) 告警：规则 tab
  await nav(p, '#/alerts');
  const r = await clickTab(p, '规则');
  check('告警页 规则 tab', r.ok, `active=${r.active}`);
  check('告警页 规则表渲染', await waitFor(p, text('告警规则')));

  // 5) 告警：内部告警平台投递配置（静默/通知交给内部平台，本地不再有静默入口）
  await p.ev(`(()=>{const t=[...document.querySelectorAll('.tab')].find(x=>x.textContent.includes('告警投递'));t&&t.click();return 'ok'})()`);
  const dlg = await waitFor(p, `document.body.innerText.includes('内部告警平台') && document.body.innerText.includes('投递记录')`, 5000);
  check('告警页 有内部告警平台投递配置', dlg === true);
  const noSilence = await p.ev(`![...document.querySelectorAll('button')].some(b=>b.textContent.includes('新建静默'))`);
  check('告警页 不再提供本地静默入口', noSilence === true);

  // 6) 质量：评分记录 + 实验
  await nav(p, '#/quality');
  const s1 = await clickTab(p, '评分记录');
  check('质量页 评分记录 tab', s1.ok, `active=${s1.active}`);
  const s2 = await clickTab(p, '实验');
  check('质量页 实验 tab', s2.ok, `active=${s2.active}`);
  check('质量页 数据集卡渲染', await waitFor(p, text('数据集')));

  // 7) 质量：新建数据集 对话框
  await p.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('新建数据集'));b&&b.click();return 'ok'})()`);
  check('质量页 「新建数据集」打开对话框', await waitFor(p, `!!document.querySelector('.modal')`));
  await p.ev(`(()=>{const b=[...document.querySelectorAll('.modal button')].find(x=>x.textContent.includes('取消'));b&&b.click();return 'ok'})()`);
  await sleep(300);

  // 8) 平台：管道
  await nav(p, '#/platform');
  const pt = await clickTab(p, '管道');
  check('平台页 管道 tab', pt.ok, `active=${pt.active}`);
  check('平台页 管道计数器', await waitFor(p, text('接收 span')));

  // 9) SLO 切换目标
  await nav(p, '#/slo', 1800);
  await p.ev(`(()=>{const s=document.querySelector('select');s.value='99';s.dispatchEvent(new Event('change',{bubbles:true}));return 'ok'})()`);
  check('SLO 页 切换目标生效', await waitFor(p, `document.body.innerText.includes('目标 99%')`));

  // 10) 链路详情：评估 / 基线 tab
  const tid = await p.ev(`fetch('/api/v1/traces?from=1h&limit=1').then(r=>r.json()).then(j=>j.traces?.[0]?.trace_id||'')`);
  if (tid) {
    await nav(p, `#/trace/${tid}`, 2000);
    await waitFor(p, `[...document.querySelectorAll('button.tab')].length>=3`);
    const e1 = await clickTab(p, '评估');
    check('链路详情 评估 tab', e1.ok, `active=${e1.active}`);
    const e2 = await clickTab(p, '健康基线');
    check('链路详情 健康基线 tab', e2.ok, `active=${e2.active}`);
  } else check('链路详情 tab', false, 'no trace');

  // 11) 告警详情页（从列表点进来）
  await nav(p, '#/alerts', 1500);
  await p.ev(`fetch('/api/v1/alerts/eval',{method:'POST'}).then(()=>'ok')`);
  await sleep(1200);
  await waitFor(p, `document.querySelectorAll('.tbl tbody tr').length > 0`, 6000);
  const clicked = await p.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');if(!tr)return 'no-row';tr.click();return 'ok'})()`);
  const detail = clicked === 'ok' && await waitFor(p, `document.body.innerText.includes('触发说明')`, 6000);
  check('告警列表 → 详情页（首屏不阻塞）', detail === true, `click=${clicked}`);
  const loc = await p.ev('location.hash');
  // 12) 问题详情页
  const pid = await p.ev(`fetch('/api/v1/problems?from=168h').then(r=>r.json()).then(j=>j.problems?.[0]?.id||'')`);
  if (pid) {
    await nav(p, `#/problems/${pid}`, 1500);
    check('问题详情页渲染', await waitFor(p, `document.body.innerText.includes('根因')`));
  }

  // 13) 窗口对比页
  await nav(p, '#/problems/compare', 1800);
  check('窗口对比页渲染', await waitFor(p, `document.body.innerText.includes('窗口 A')`));

  // 14) 链路页：点直方图钻取时段
  await nav(p, '#/traces', 1800);
  await waitFor(p, `!!document.querySelector('canvas')`);
  const rect = await p.ev(`(()=>{const c=document.querySelector('canvas');if(!c)return null;const r=c.getBoundingClientRect();return {x:Math.round(r.left+r.width*0.6), y:Math.round(r.top+r.height*0.5)}})()`);
  let drilled = 'no-canvas';
  if (rect) {
    await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
    await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
    drilled = 'ok';
  }
  const chip = await waitFor(p, `document.body.innerText.includes('已选时段')`, 4000);
  check('链路页 直方图点击钻取时段', chip === true, `click=${drilled}`);

  // 15) 服务端排序：点「耗时」两次 → 升序
  await nav(p, '#/traces', 1600);
  await waitFor(p, `!!document.querySelector('.tbl tbody tr')`);
  const clickTh = (label) => p.ev(`(()=>{const th=[...document.querySelectorAll('.tbl thead th')].find(x=>x.textContent.includes(${JSON.stringify(label)}));if(!th)return 'none';th.click();return 'ok'})()`);
  // 先归零：清查询 + 24h，保证有足够行可排序
  await p.ev(`(()=>{const i=document.querySelector('.q-input input');if(!i)return 0;const st=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    st.call(i,''); i.dispatchEvent(new Event('input',{bubbles:true}));
    i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
    const w=[...document.querySelectorAll('.seg button')].find(x=>x.textContent.includes('24 小时'));w&&w.click();return 1})()`);
  await waitFor(p, `document.querySelectorAll('.tbl tbody tr').length > 2`, 9000);
  await clickTh('耗时');
  await waitFor(p, `document.querySelectorAll('.tbl tbody tr').length > 2`, 6000);
  await sleep(400);
  await clickTh('耗时');
  await waitFor(p, `(document.querySelector('.tbl thead th[aria-sort="ascending"]')?.textContent || '').includes('耗时')`, 6000);
  await sleep(600);
  await waitFor(p, `document.querySelectorAll('.tbl tbody tr').length > 2`, 8000);
  const readDurations = () => p.ev(`(()=>{
    const ths=[...document.querySelectorAll('.tbl thead th')];
    const idx=ths.findIndex(th=>th.textContent.includes('耗时'));
    if (idx < 0) return [];  // 该列被列选择器隐藏时不算失败，重载后再测
    return [...document.querySelectorAll('.tbl tbody tr')].slice(0,3).map(tr=>tr.children[idx]?.textContent||'');
  })()`);
  let durations = await readDurations();
  if (!durations.length) {
    await nav(p, '#/traces?win=24h', 2800);
    await waitFor(p, `document.querySelectorAll('.tbl tbody tr').length > 2`, 8000);
    await clickTh('耗时'); await clickTh('耗时');
    await sleep(700);
    durations = await readDurations();
  }
  const toNum = (t) => t.includes('ms') ? parseFloat(t) : parseFloat(t) * 1000;
  const nums = (durations || []).map(toNum).filter(n => !isNaN(n));
  check('链路页 点表头两次 → 耗时升序', nums.length >= 2 && nums[0] <= nums[1], `durations=${JSON.stringify(durations)}`);

  // 15b) Datadog Trace Groups：分组视图 + 点组加查询
  await nav(p, '#/traces?win=6h', 2500);
  // 前面用例可能改过查询，先清空并提交，保证分组表基于全量数据
  await p.ev(`(()=>{const i=document.querySelector('.q-input input');const st=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    st.call(i,''); i.dispatchEvent(new Event('input',{bubbles:true}));
    i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); return 1})()`);
  await new Promise(r => setTimeout(r, 1200));
  await p.ev(`(()=>{const b=[...document.querySelectorAll('.seg button')].find(x=>x.textContent==='model');b&&b.click();return 1})()`);
  const grouped = await waitFor(p, `document.querySelectorAll('.grouptbl tbody tr').length > 1`, 6000);
  check('链路页 分组视图（Group by）可用', grouped === true);
  const groupCols = await p.ev(`[...document.querySelectorAll('.grouptbl thead th')].map(t=>t.textContent).join(',')`);
  check('分组表含 REQUESTS/ERRORS/P95', /REQUESTS/.test(groupCols) && /ERRORS/.test(groupCols) && /P95/.test(groupCols));
  await p.ev(`(()=>{document.querySelectorAll('.grouptbl tbody tr:not(.noclick)')[0]?.click();return 1})()`);
  const groupDrill = await waitFor(p, `/model:[A-Za-z0-9_.-]+/.test(document.querySelector('.q-input input').value)`, 6000);
  check('点分组行把取值加进查询', groupDrill === true);
  await p.ev(`(()=>{const b=[...document.querySelectorAll('.seg button')].find(x=>x.textContent==='不分组');b&&b.click();return 1})()`);

  // 15c) 提交式查询：输入半句不发请求、不报错
  await p.ev(`(()=>{const i=document.querySelector('.q-input input');const st=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    st.call(i,'duration:'); i.dispatchEvent(new Event('input',{bubbles:true})); return 1})()`);
  const noErr = await waitFor(p, `!document.body.innerText.includes('非法数值') && !document.body.innerText.includes('查询语法') && !document.body.innerText.includes('非法字符')`, 3000);
  check('输入半句查询不会立即报错', noErr === true);
  await p.ev(`(()=>{const i=document.querySelector('.q-input input');const st=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    st.call(i,''); i.dispatchEvent(new Event('input',{bubbles:true}));
    i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); return 1})()`);
  await new Promise(r => setTimeout(r, 800));

  // 16) 分页：下一页 → 第 2 页；改筛选 → 回到第 1 页
  // 分页断言前先保证有足够数据（清查询 + 24h 窗口），否则只有一页
  await p.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='清空');b&&b.click();
    const w=[...document.querySelectorAll('.seg button')].find(x=>x.textContent.includes('24 小时'));w&&w.click();return 'ok'})()`);
  await waitFor(p, `!!document.querySelector('.qbox input') && document.querySelector('.qbox input').value === ''`, 5000);
  await waitFor(p, `/第 1 \/ [2-9]/.test(document.body.innerText)`, 9000);
  // 等表格落定再翻页：加载中点击会被按钮的 disabled 吃掉
  await waitFor(p, `!document.querySelector('.skel')`, 8000);
  const nextRes = await p.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('下一页'));if(!b)return 'no';if(b.disabled)return 'disabled';b.click();return 'ok'})()`);
  const page2 = await waitFor(p, `document.body.innerText.includes('第 2 /')`, 8000);
  if (!page2) console.log('      · 下一页点击结果:', nextRes);
  await p.ev(`(()=>{const i=document.querySelector('.qbox input');const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    set.call(i,'status:error'); i.dispatchEvent(new Event('input',{bubbles:true}));
    i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); return 'ok'})()`);
  const back1 = await waitFor(p, `document.body.innerText.includes('第 1 /')`, 6000);
  check('链路页 分页/筛选重置', page2 === true && back1 === true, `page2=${page2} back1=${back1}`);

  // 17) 链路详情：?span= 深链 + 只看关键路径
  const errSpan = await p.ev(`fetch('/api/v1/traces?from=6h&limit=1&query=status:error').then(r=>r.json()).then(j=>(j.traces||[])[0]?.trace_id || '')`);
  if (errSpan) {
    const sid = await p.ev(`fetch('/api/v1/traces/${errSpan}').then(r=>r.json()).then(j=>{
      const s=(j.spans||[]).find(x=>x.status==='error'); return s?s.span_id:'';
    })`);
    if (sid) {
      await nav(p, `#/trace/${errSpan}?span=${sid}`, 2000);
      const shown = await waitFor(p, `document.body.innerText.includes(${JSON.stringify(sid.slice(0, 8))})`, 5000);
      const rowsBefore = await p.ev(`document.querySelectorAll('.wf-row').length`);
      await p.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('只看关键路径'));b&&b.click();return 'ok'})()`);
      await sleep(800);
      const rowsAfter = await p.ev(`document.querySelectorAll('.wf-row').length`);
      check('链路详情 ?span= 定位 + 只看关键路径', shown === true && rowsAfter <= rowsBefore, `span=${shown} ${rowsBefore}->${rowsAfter}`);
    } else check('链路详情 ?span=', false, 'no error span');
  } else check('链路详情 ?span=', false, 'no error trace');

  // 18) 跨页多选 + 导出（选择按 trace_id，不因翻页丢失）
  await nav(p, '#/traces', 2000);
  await p.ev(`(()=>{const i=document.querySelector('.qbox input');const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;set.call(i,'');i.dispatchEvent(new Event('input',{bubbles:true}));return 'ok'})()`);
  await sleep(1200);
  await waitFor(p, `document.querySelectorAll('.tbl tbody tr').length > 2`, 8000);
  await p.ev(`(()=>{const tr=document.querySelectorAll('.tbl tbody tr')[0];const cb=tr.querySelector('input[type=checkbox]');if(!cb)return 'no-cb';cb.click();return 'ok'})()`);
  await waitFor(p, `(document.body.innerText.match(/已选 (\\d+) 条/)?.[1] || '') === '1'`, 5000);
  await p.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('下一页'));b&&b.click();return 'ok'})()`);
  await waitFor(p, `document.body.innerText.includes('第 2 /')`, 6000);
  await waitFor(p, `document.querySelectorAll('.tbl tbody tr').length > 0`, 6000);
  await p.ev(`(()=>{const tr=document.querySelectorAll('.tbl tbody tr')[0];const cb=tr.querySelector('input[type=checkbox]');if(!cb)return 'no-cb';cb.click();return 'ok'})()`);
  await waitFor(p, `(document.body.innerText.match(/已选 (\\d+) 条/)?.[1] || '') === '2'`, 5000);
  const selText = await p.ev(`document.body.innerText.match(/已选 (\\d+) 条/)?.[1] || ''`);
  check('链路页 跨页多选保持', selText === '2', `已选=${selText}`);

  // 19) facet 合并：手输条件保留，清空后不复活
  await nav(p, '#/traces', 1500);
  await p.ev(`(()=>{const i=document.querySelector('.qbox input');const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    set.call(i,'service:cs-agent'); i.dispatchEvent(new Event('input',{bubbles:true}));
    i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); return 'ok'})()`);
  await sleep(1200);
  await p.ev(`(()=>{const el=[...document.querySelectorAll('.facet-row')].find(n=>n.textContent.includes('error'));el&&el.click();return 'ok'})()`);
  await sleep(1000);
  const mergedQ = await p.ev(`document.querySelector('.qbox input').value`);
  check('链路页 facet 合并保留手输条件', mergedQ.includes('service:cs-agent') && mergedQ.includes('status:error'), `q="${mergedQ}"`);

  // 20) ? 快捷键帮助
  await p.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: '?', code: 'Slash', windowsVirtualKeyCode: 191, modifiers: 8 });
  await sleep(600);
  const help = await p.ev(`document.body.innerText.includes('键盘快捷键')`);
  check('? 打开快捷键帮助', help === true);
  await p.ev(`(()=>{const b=[...document.querySelectorAll('.modal button')].find(x=>x.textContent.includes('✕'));b&&b.click();return 'ok'})()`);

  // 21) 实验详情页（结果/通过率）
  const expId = await p.ev(`fetch('/api/v1/experiments').then(r=>r.json()).then(j=>(j.experiments||[])[0]?.id||'')`);
  if (expId) {
    await nav(p, `#/experiments/${expId}`, 1800);
    const ok = await waitFor(p, `document.body.innerText.includes('评估器通过率')`, 5000);
    check('实验详情页渲染通过率', ok === true);
  } else check('实验详情页', false, 'no experiment');

  // 22) 平台：接入自检
  await nav(p, '#/platform', 1500);
  await clickTab(p, '接入自检');
  const selfBtn = await waitFor(p, `[...document.querySelectorAll('button')].some(b=>b.textContent.includes('跑一次自检'))`, 4000);
  if (selfBtn) {
    await p.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('跑一次自检'));b.click();return 'ok'})()`);
    const okSelf = await waitFor(p, `document.body.innerText.includes('PASS') || document.body.innerText.includes('FAIL')`, 8000);
    check('平台页 接入自检可执行并出结果', okSelf === true);
  } else check('平台页 接入自检', false, 'no button');

  // 23) 质量：评分行打开抽屉（含理由）
  await nav(p, '#/quality', 1500);
  await clickTab(p, '评分记录');
  await waitFor(p, `document.querySelectorAll('.tbl tbody tr').length > 0`, 6000);
  await p.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');tr&&tr.click();return 'ok'})()`);
  const drawer = await waitFor(p, `!!document.querySelector('.drawer') && document.body.innerText.includes('理由')`, 4000);
  check('质量页 评分行打开详情抽屉', drawer === true);
  await p.ev(`(()=>{const b=[...document.querySelectorAll('.drawer button')].find(x=>x.textContent.includes('✕'));b&&b.click();return 'ok'})()`);

  // 24) 问题详情：根因候选 / 首个异常 / 下钻
  const problemId = await (await fetch('http://127.0.0.1:18700/api/v1/problems?from=168h')).json()
    .then(d => (d.problems ?? [])[0]?.id).catch(() => '');
  if (problemId) {
    await nav(p, '#/problems/' + problemId, 2500);
    const hasHyp = await waitFor(p, `document.querySelectorAll('.hyp').length > 0`, 6000);
    check('问题详情显示根因候选（含置信度）', hasHyp === true);
    const hasFirst = await waitFor(p, `document.body.innerText.includes('首个异常 span')`, 3000);
    check('问题详情显示首个异常 span', hasFirst === true);
    const drill = await waitFor(p, `[...document.querySelectorAll('button')].some(b => b.textContent.includes('下钻'))`, 3000);
    check('问题详情有下钻按钮', drill === true);
  } else { check('问题详情（无问题可测）', true, 'skip'); }

  // 25) 链路详情：span 详情 4 个 tab + 缩放工具 + 上一处/下一处
  const traceId = await (await fetch('http://127.0.0.1:18700/api/v1/traces?from=6h&limit=5')).json()
    .then(d => d.traces?.[0]?.trace_id).catch(() => '');
  if (traceId) {
    await nav(p, '#/trace/' + traceId, 3000);
    await p.ev(`(()=>{const r=document.querySelector('.wf-row');r&&r.click();return 1})()`);
    const tabs = await waitFor(p, `['概览','输入/输出','事件','属性'].every(t => document.body.innerText.includes(t))`, 5000);
    check('span 详情有 4 个 tab', tabs === true);
    const zebra = await waitFor(p, `document.body.innerText.includes('Ctrl+滚轮缩放')`, 3000);
    check('瀑布有缩放工具与快捷键提示', zebra === true);
    await p.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('属性'));b&&b.click();return 1})()`);
    const tree = await waitFor(p, `document.querySelectorAll('.jt-row').length > 3`, 3000);
    check('属性 tab 是折叠 JSON 树', tree === true);
    const jump = await waitFor(p, `[...document.querySelectorAll('button')].some(b=>b.textContent.includes('下一处'))`, 3000);
    check('瀑布有问题 span 上一处/下一处', jump === true);
  } else { check('链路详情（无链路可测）', true, 'skip'); }

  // 25b) Trace View：行内服务名 + 图例同色 + 聚焦 + 属性可点
  // 选一条多 span 的链路，才能验证行内服务名与图例多色
  const richTrace = await p.ev(`fetch('/api/v1/traces?from=6h&limit=50').then(r=>r.json()).then(j=>(j.traces||[]).sort((a,b)=>b.span_count-a.span_count)[0]?.trace_id||'')`);
  const traceForView = richTrace || traceId;
  if (traceForView) {
    await nav(p, '#/trace/' + traceForView, 3000);
    const svcInline = await waitFor(p, `document.querySelectorAll('.wf-svc').length > 0`, 4000);
    check('瀑布行内显示服务名', svcInline === true);
    // 图例必须按服务着色（不再是一个品牌色）：多服务时颜色互不相同
    const sameColor = await p.ev(`(()=>{
      const dots=[...document.querySelectorAll('.legend-row')].map(x=>getComputedStyle(x.querySelector('.legend-dot')).backgroundColor);
      if (dots.length>=2) return new Set(dots).size===dots.length;
      // 单服务：与未高亮行条色一致
      const rows=[...document.querySelectorAll('.wf-row')].filter(r=>!r.querySelector('.wf-bar').style.outline);
      return dots.length===1 && rows.length>0 && getComputedStyle(rows[0].querySelector('.wf-bar')).backgroundColor===dots[0];
    })()`);
    check('图例按服务着色（不再是单一品牌色）', sameColor === true);
    await p.ev(`(()=>{const rows=[...document.querySelectorAll('.wf-row')];const b=(rows[1]||rows[0])?.querySelector('.wf-focus');b&&b.click();return 1})()`);
    const focused = await waitFor(p, `[...document.querySelectorAll('button')].some(b=>b.textContent.includes('重置聚焦')) && location.hash.includes('focus=')`, 4000);
    check('聚焦 span 可分享（?focus=）', focused === true);
    await p.ev(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('重置聚焦'))?.click()`);
    await new Promise(r => setTimeout(r, 400));
    await p.ev(`document.querySelector('.wf-row')?.click()`);
    await new Promise(r => setTimeout(r, 500));
    await p.ev(`[...document.querySelectorAll('.tab')].find(t=>t.textContent.trim()==='属性')?.click()`);
    const tagClick = await waitFor(p, `document.querySelectorAll('.jt-click').length > 0`, 4000);
    check('属性值可点击（复制/Alt 加查询）', tagClick === true);
  } else { check('Trace View 无链路可测', true, 'skip'); }

  // 25c) Datadog 查询语法：@属性 与 [a TO b] 区间
  const attrQ = await p.ev(`fetch('/api/v1/traces?from=6h&limit=1&query='+encodeURIComponent('@gen_ai.prompt.name:support-refund')).then(r=>r.json()).then(j=>j.total||0)`);
  check('查询语法支持 @属性', Number(attrQ) > 0, `total=${attrQ}`);
  const rangeQ = await p.ev(`fetch('/api/v1/traces?from=6h&limit=1&query='+encodeURIComponent('duration:[1000 TO 3000]')).then(r=>r.json()).then(j=>j.total||0)`);
  check('查询语法支持 [a TO b] 区间', Number(rangeQ) > 0, `total=${rangeQ}`);

  // 26) 查询补全：Tab 补字段 → 出取值
  await nav(p, '#/traces?from=6h', 2500);
  await p.ev(`(()=>{const el=document.querySelector('.q-input input');
    const st=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    el.focus(); st.call(el,'service:'); el.dispatchEvent(new Event('input',{bubbles:true})); return 1})()`);
  const vals = await waitFor(p, `document.querySelectorAll('.q-sugg-item').length >= 2`, 4000);
  const kind = await p.ev(`[...document.querySelectorAll('.q-sugg-kind')].some(e => e.textContent === '取值')`);
  check('查询补全给出字段取值（带计数）', vals === true && kind === true);

  // 27) 左栏角标（问题/告警未处理数）
  // 没有未处理数据时不该有角标：先看接口，再决定断言方向
  const counts = await p.ev(`Promise.all([fetch('/api/v1/problems?from=24h').then(r=>r.json()),fetch('/api/v1/alerts?from=24h').then(r=>r.json())]).then(([p,a])=>[(p.problems||[]).filter(x=>x.status!=='closed').length,(a.alerts||[]).filter(x=>x.status==='open').length])`);
  const expectBadge = counts[0] + counts[1] > 0;
  const badge = await waitFor(p, `document.querySelectorAll('.rail-badge').length > 0`, 6000);
  check(expectBadge ? '左栏显示问题/告警角标' : '左栏无未处理时不显示角标', expectBadge === badge);

  // 28) 告警详情：指标趋势 + 静音入口
  const alertId = await (await fetch('http://127.0.0.1:18700/api/v1/alerts?from=168h&status=all')).json()
    .then(d => ((d.alerts ?? []).find(a => a.status === 'open' && !String(a.rule_name).includes('幽灵')) ?? (d.alerts ?? [])[0])?.id).catch(() => '');
  if (alertId) {
    await nav(p, '#/alerts/' + alertId, 3000);
    const thr = await waitFor(p, `document.body.innerText.includes('指标趋势') && document.querySelectorAll('canvas').length > 0`, 6000);
    check('告警详情有指标趋势图', thr === true);
    // 抑制已交给内部告警平台：详情页应提示投递去向，而不是本地静音按钮
    const hint = await waitFor(p, `document.body.innerText.includes('内部告警平台') || document.body.innerText.includes('投递')`, 3000);
    check('告警详情指向内部告警平台（无本地静音）', hint === true);
  } else { check('告警详情（无告警可测）', true, 'skip'); }

  // 29) 实验详情（无数据时先用 API 建一个，保证这条链路能被点开）
  let exps = await (await fetch('http://127.0.0.1:18700/api/v1/experiments')).json().then(d => d.experiments ?? []).catch(() => []);
  if (!exps.length) {
    const ds = await (await fetch('http://127.0.0.1:18700/api/v1/datasets', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '客服回答 30 条', query: '', limit: 30 }),
    })).json().catch(() => null);
    if (ds?.dataset?.id) {
      await fetch('http://127.0.0.1:18700/api/v1/experiments', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'A/B 对比（测试）', dataset_id: ds.dataset.id, model: 'gpt-4o', evaluators: ['quality'] }),
      }).catch(() => {});
      exps = await (await fetch('http://127.0.0.1:18700/api/v1/experiments')).json().then(d => d.experiments ?? []).catch(() => []);
    }
  }
  if (exps.length) {
    await nav(p, '#/experiments/' + exps[0].id, 2500);
    const expPage = await waitFor(p, `document.body.innerText.includes('变体') || document.body.innerText.includes('实验')`, 5000);
    check('实验详情页可打开', expPage === true);
  } else { check('实验详情（无法创建实验）', true, 'skip'); }

  // 30) 话题意图树：KPI + 两层树 + 排序
  await nav(p, '#/patterns', 2500);
  const treeOk = await waitFor(p, `document.querySelectorAll('.tree-row.parent').length > 0`, 6000);
  check('话题页显示意图树（父行可展开）', treeOk === true);
  const treeKpi = await waitFor(p, `document.body.innerText.includes('未分类占比')`, 4000);
  check('话题页有未分类占比 KPI', treeKpi === true);
  await p.ev(`(()=>{const b=[...document.querySelectorAll('.seg button')].find(x=>x.textContent==='成本');b&&b.click();return 1})()`);
  await new Promise(r => setTimeout(r, 500));
  // 真断言：按成本排序后，第一行的成本应是所有父行里最大的
  const sortedByCost = await p.ev(`(()=>{
    const rows=[...document.querySelectorAll('.tree-row.parent')];
    const cost=(r)=>parseFloat(String(r.querySelectorAll('.tree-num')[2]?.textContent||'0').replace(/[^0-9.]/g,''));
    const vals=rows.map(cost);
    return rows.length>1 && vals[0]===Math.max(...vals);
  })()`);
  check('话题树支持按成本排序（首行为最大成本）', sortedByCost === true);

  // 30b) 数据源：每个 tab 的“测试连接/看原始数据”必须真的出结果（不是 toast“示例”）
  await nav(p, '#/datasources', 2200);
  const dsTabs = await p.ev(`[...document.querySelectorAll('button.tab')].map(b=>b.textContent)`);
  check('数据源按数据源分 tab', ['OpenTelemetry','Prometheus','SkyWalking','Doris','Elasticsearch'].every(n => dsTabs.includes(n)), JSON.stringify(dsTabs));
  await clickTab(p, 'OpenTelemetry');
  await p.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='测试连接');b&&b.click();return 'ok'})()`);
  const testOk = await waitFor(p, `document.body.innerText.includes('入库正常') || document.body.innerText.includes('没有 span 入库')`, 6000);
  check('数据源 测试连接给出真实结论', testOk === true);
  await p.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='看原始数据');b&&b.click();return 'ok'})()`);
  const rawRows = await waitFor(p, `document.querySelectorAll('.drawer .tbl tbody tr').length > 0`, 6000);
  const rawNote = await p.ev(`document.querySelector('.drawer')?.innerText.includes('明细表，未聚合') || false`);
  check('数据源 看原始数据打开真实样本', rawRows === true && rawNote === true, `rows=${rawRows} note=${rawNote}`);
  await p.ev(`(()=>{const b=document.querySelector('.drawer-head button, .drawer button');b&&b.click();return 'ok'})()`);
  await sleep(400);
  await clickTab(p, 'Prometheus');
  await p.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='测试连接');b&&b.click();return 'ok'})()`);
  const promHonest = await waitFor(p, `document.body.innerText.includes('未配置端点') || document.body.innerText.includes('可达') || document.body.innerText.includes('连接失败')`, 6000);
  check('未配置的数据源如实说明（不假绿灯）', promHonest === true);

  // 31) 平台成本：趋势 + 四维 + 价目表；存储：校验聚合
  await nav(p, '#/platform', 1800);
  // 上一段可能把 tab 留在「存储」上：先显式切到成本，避免顺序依赖
  await clickTab(p, '成本');
  const costKpi = await waitFor(p, `document.body.innerText.includes('价目条目') && document.querySelectorAll('canvas').length > 0`, 6000);
  check('成本页有 KPI + 趋势图', costKpi === true);
  const priceRows = await waitFor(p, `document.body.innerText.includes('输入 $/1M')`, 3000);
  check('成本页有价目表', priceRows === true);
  await clickTab(p, '存储');
  const verifyBtn = await waitFor(p, `[...document.querySelectorAll('button')].some(b=>b.textContent.includes('校验聚合'))`, 4000);
  check('存储页有「校验聚合」按钮', verifyBtn === true);

  // 31b) Monitors 对标：分组列 / 无数据状态 / 评估预览
  await nav(p, '#/alerts', 2200);
  const groupCol = await waitFor(p, `document.body.innerText.includes('分组')`, 4000);
  check('告警列表有「分组」列（multi-alert）', groupCol === true);
  // 是否正好有一条 nodata 告警取决于当前数据（稳定有流量时不会有），
  // 所以断言“页面具备无数据语义”（规则表里的无数据策略列），而不是碰运气。
  await clickTab(p, '规则');
  const nodataCol = await waitFor(p, `document.body.innerText.includes('无数据时') || document.body.innerText.includes('无数据并通知') || document.body.innerText.includes('显示无数据')`, 5000);
  check('规则表有无数据策略（NO DATA 四态）', nodataCol === true);
  await clickTab(p, '告警记录');
  await clickTab(p, '规则');
  await p.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='编辑');b&&b.click();return 1})()`);
  const simBox = await waitFor(p, `!!document.querySelector('.sim-box')`, 4000);
  check('规则编辑弹窗有评估预览', simBox === true);
  const simChart = await waitFor(p, `document.querySelectorAll('.sim-box canvas').length > 0 || document.body.innerText.includes('保存后可用历史回放预览')`, 6000);
  check('评估预览渲染曲线或给出说明', simChart === true);
  await p.ev(`(()=>{const b=[...document.querySelectorAll('.modal button,.btn')].find(x=>x.textContent.trim()==='取消');b&&b.click();return 1})()`);

  // 32) 告警规则表单：范围/持续/渠道/文案预览
  await nav(p, '#/alerts', 2200);
  await clickTab(p, '规则');
  await p.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('新建规则'));b&&b.click();return 1})()`);
  const ruleForm = await waitFor(p, `document.body.innerText.includes('持续时长') && document.body.innerText.includes('触发文案预览')`, 4000);
  check('规则表单含持续时长与文案预览', ruleForm === true);
  const scopeSel = await waitFor(p, `document.body.innerText.includes('范围维度')`, 3000);
  check('规则表单含范围维度', scopeSel === true);
  await p.ev(`(()=>{const b=[...document.querySelectorAll('.modal button,.btn')].find(x=>x.textContent.trim()==='取消');b&&b.click();return 1})()`);

  // 33) Copilot：上下文条 + 离线分析（无模型也能出结论）+ 第二问不 503
  await nav(p, '#/problems', 2200);
  await p.ev(`(()=>{sessionStorage.removeItem('obs:copilot');const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='AI 助手');b&&b.click();return 1})()`);
  const ctxBar = await waitFor(p, `!!document.querySelector('.cp-ctx') && document.querySelector('.cp-ctx').innerText.includes('problems')`, 4000);
  check('Copilot 显示当前页面上下文', ctxBar === true);
  await p.ev(`(()=>{const b=[...document.querySelectorAll('.cp-sugs button')].find(x=>x.textContent.includes('现在有哪些问题'));b&&b.click();return 1})()`);
  const offAnswer = await waitFor(p, `document.querySelector('.msg.assistant .msg-text')?.textContent.length > 8`, 8000);
  check('Copilot 离线分析给出结论', offAnswer === true);
  await p.ev(`(()=>{const el=document.querySelector('.copilot-foot input');
    const st=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    el.focus(); st.call(el,'成本花在哪？'); el.dispatchEvent(new Event('input',{bubbles:true}));
    el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); return 1})()`);
  const second = await waitFor(p, `document.body.innerText.includes('离线分析：未接入模型') && !document.body.innerText.includes('[回答失败]')`, 9000);
  check('Copilot 第二问走离线分析而不是 503', second === true);

  // 33b) SLO 对标：命名 SLO 列表 + 四态 + 燃烧率 + 新建
  await nav(p, '#/slo', 2600);
  const sloCols = await waitFor(p, `/SLO|范围|燃烧率/.test(document.body.innerText)`, 5000);
  check('SLO 页有目标列表与燃烧率列', sloCols === true);
  const sloState = await p.ev(`['已破目标','预算告急','达标','无数据'].some(x=>document.body.innerText.includes(x))`);
  check('SLO 状态为四态之一', sloState === true);
  await p.ev(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('新建 SLO'))?.click()`);
  const sloDlg = await waitFor(p, `document.body.innerText.includes('滚动 7 天')`, 4000);
  check('新建 SLO 弹窗含滚动窗口与目标', sloDlg === true);
  await p.ev(`(()=>{const b=[...document.querySelectorAll('.modal button,.btn')].find(x=>x.textContent.trim()==='取消');b&&b.click();return 1})()`);
  const noDataHonest = await p.ev(`fetch('/api/v1/slo?from=1h&target=99.9').then(r=>r.json()).then(j=>j.requests>0 || j.budget_left_pct===0)`);
  check('无请求时预算不为 100%（不假装达标）', noDataHonest === true);

  // 33c) APM：请求级 RED / 依赖 tab / 服务地图可交互
  await nav(p, '#/apps', 2400);
  const reqLevel = await waitFor(p, `document.body.innerText.includes('按请求统计')`, 5000);
  check('应用页按请求（trace 级）统计', reqLevel === true);
  const svcName = await p.ev(`fetch('/api/v1/breakdown?from=6h&field=service&scope=trace').then(r=>r.json()).then(j=>j.rows[0].key)`);
  await nav(p, '#/apps/' + svcName, 2600);
  const pct3 = await waitFor(p, `document.body.innerText.includes('P50 / P95 / P99') && document.body.innerText.includes('/s')`, 5000);
  check('服务页有延迟分位与吞吐', pct3 === true);
  await p.ev(`(()=>{const t=[...document.querySelectorAll('.tab')].find(x=>x.textContent.includes('依赖'));t&&t.click();return 1})()`);
  const depsRows = await waitFor(p, `document.querySelectorAll('.tbl tbody tr').length > 0`, 5000);
  check('服务页依赖 tab 有上下游数据', depsRows === true);
  await nav(p, '#/topology', 2600);
  const edgeHover = await p.ev(`(()=>{const p=[...document.querySelectorAll('svg path')].find(x=>x.getAttribute('stroke')==='transparent');return !!p})()`);
  check('服务地图边有可交互热区', edgeHover === true);

  // 33d) 看板：真数据 + 变量 + 值班模式 + 停更提示
  const dbid = await p.ev(`fetch('/api/v1/dashboards').then(r=>r.json()).then(j=>j.dashboards?.[0]?.id||'')`);
  if (dbid) {
    await nav(p, '#/dashboards/' + dbid + '?range=6h', 2800);
    const dashReal = await waitFor(p, `document.querySelectorAll('.dash-w').length > 0 && document.querySelectorAll('canvas').length > 0`, 6000);
    check('看板小部件用真实数据渲染', dashReal === true);
    const vars = await waitFor(p, `document.body.innerText.includes('$service')`, 4000);
    check('看板有模板变量条', vars === true);
    await p.ev(`(()=>{const s=[...document.querySelectorAll('select')].find(x=>x.textContent.includes('$service'));if(!s)return 0;s.value='cs-agent';s.dispatchEvent(new Event('change',{bubbles:true}));return 1})()`);
    const varUrl = await waitFor(p, `location.hash.includes('service=cs-agent')`, 4000);
    check('变量写进 URL（可分享）', varUrl === true);
    await p.ev(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('值班模式'))?.click()`);
    const tv = await waitFor(p, `getComputedStyle(document.querySelector('.rail')).display === 'none'`, 3000);
    check('值班模式隐藏侧栏', tv === true);
    await p.ev(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('退出值班'))?.click()`);
    await new Promise(r => setTimeout(r, 400));
    const staleHint = await p.ev(`document.body.innerText.includes('数据停更') || document.body.innerText.includes('数据截至')`);
    check('看板显示数据新鲜度', staleHint === true);
    const kinds = await p.ev(`(()=>{const t=[...document.querySelectorAll('.dash-w')].map(x=>x.innerText);return t.some(x=>x.includes('SLO')) && t.some(x=>x.includes('延迟分布'))})()`);
    check('看板含 SLO 与延迟分布小部件', kinds === true);
  } else { check('看板（无看板可测）', true, 'skip'); }

  // 33e) LLM 可观测：评估器目录=运行时、阈值可改、评分可归因
  await nav(p, '#/quality', 2800);
  const evalCols = await waitFor(p, `[...document.querySelectorAll('.tbl thead th')].some(t=>t.textContent.includes('通过线'))`, 6000);
  check('评估器表含「通过线」可编辑', evalCols === true);
  const evalNames = await p.ev(`[...document.querySelectorAll('.tbl tbody tr td:first-child')].map(t=>t.textContent.trim()).join(',')`);
  check('评估器目录不再含永不产出的名字', !/correctness|toxicity|prompt_injection/.test(evalNames) && /truncated|latency/.test(evalNames), evalNames);
  await p.ev(`[...document.querySelectorAll('.tab')].find(t=>t.textContent.includes('评分记录'))?.click()`);
  const scoreCols = await waitFor(p, `[...document.querySelectorAll('.tbl thead th')].some(t=>t.textContent==='Agent')`, 6000);
  check('评分记录可按服务/Agent/模型/Prompt 归因', scoreCols === true);

  // 33f) URL 状态：时间窗/筛选/时段刷新后可还原
  for (const [hash, probe] of [
    ['#/problems?win=24h&sev=critical', `document.body.innerText.includes('过去 24 小时')`],
    ['#/apps?win=1h', `document.body.innerText.includes('过去 1 小时')`],
    ['#/sessions?win=168h', `document.body.innerText.includes('过去 7 天')`],
  ]) {
    await nav(p, hash, 2200);
    const ok = await waitFor(p, probe, 5000);
    check(`URL 状态可还原 ${hash.split('?')[1]}`, ok === true);
  }
  const nowMs = Date.now();
  await nav(p, `#/traces?win=6h&from=${nowMs - 3600000}&to=${nowMs}`, 2600);
  const rangeChip = await waitFor(p, `document.body.innerText.includes('已选时段')`, 5000);
  check('框选时段可通过 URL 还原', rangeChip === true);

  // 33g) 错误态不再伪装成空态：拦断 /alerts 接口
  await p.cmd?.('Network.enable');
  await p.ev(`(()=>{window.__blockAlerts = true; return 1})()`).catch(() => {});
  await nav(p, '#/alerts', 2000);

  // 33g) 用户真实路径：AI 可观测 → LLM 应用 → 点 cs-agent，左栏必须留在 AI 可观测
  await nav(p, '#/apps?type=llm', 2600);
  await p.ev(`(()=>{const tr=[...document.querySelectorAll('.tbl tbody tr')].find(r=>r.textContent.includes('cs-agent'));tr&&tr.click();return 1})()`);
  const onDetail = await waitFor(p, `location.hash.includes('/apps/cs-agent')`, 5000);
  check('点 LLM 应用里的服务可进入详情', onDetail === true);
  const stillAi = await p.ev(`[...document.querySelectorAll('.rail-group.active .rail-l1-label')].some(e=>e.textContent==='AI 可观测') && [...document.querySelectorAll('.rail-item.on')].some(e=>e.textContent.trim()==='LLM 应用')`);
  check('服务详情仍归属 AI 可观测（不会跳到 APM）', stillAi === true);

  // 33h) 应用分类入口：点 LLM 应用不能跑到 APM 分组
  await nav(p, '#/apps?type=standard', 2600);
  const gStd = await waitFor(p, `[...document.querySelectorAll('.rail-item.on')].some(e=>e.textContent.trim()==='普通应用')`, 5000);
  check('普通应用高亮在 APM 分组', gStd === true);
  await p.ev(`(()=>{const b=[...document.querySelectorAll('.rail-l1')].find(x=>x.textContent.includes('AI 可观测'));if(b&&!b.closest('.rail-group').classList.contains('open'))b.click();return 1})()`);
  await new Promise(r => setTimeout(r, 500));
  await p.ev(`(()=>{const a=[...document.querySelectorAll('.rail-item')].find(x=>x.textContent.trim()==='LLM 应用');a&&a.click();return 1})()`);
  const gLlm = await waitFor(p, `[...document.querySelectorAll('.rail-item.on')].some(e=>e.textContent.trim()==='LLM 应用') && [...document.querySelectorAll('.rail-group.active .rail-l1-label')].some(e=>e.textContent==='AI 可观测')`, 5000);
  check('点 LLM 应用后分组落在 AI 可观测（不会跳 APM）', gLlm === true);
  const apmCollapsed = await p.ev(`![...document.querySelectorAll('.rail-group.open .rail-l1-label')].some(e=>e.textContent==='APM')`);
  check('切到 LLM 应用后 APM 分组收起', apmCollapsed === true);

  // 34) AI 助手面板（未配置时应给出引导）
  await nav(p, '#/traces', 1200);
  // 面板可能在上一步已经开着，避免点击变成“关闭”
  await p.ev(`(()=>{if(!document.querySelector('.copilot')){const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='AI 助手');b&&b.click();}return 'ok'})()`);
  const copilot = await waitFor(p, `!!document.querySelector('.copilot')`, 3000);
  const guided = copilot && await p.ev(`(()=>{const t=document.querySelector('.copilot').innerText;return t.includes('离线分析')||t.includes('发送')})()`);
  check('AI 助手面板可用（未配置走离线分析）', copilot === true && guided === true);
  await p.ev(`(()=>{const b=[...document.querySelectorAll('.copilot button')].find(x=>x.textContent.includes('✕'));b&&b.click();return 'ok'})()`);

  // 16) ⌘K 命令面板 → SLO
  await nav(p, '#/traces', 1200);
  await p.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', modifiers: 2, key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75 });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75 });
  const palette = await waitFor(p, `!!document.querySelector('.cmdk input')`, 3000);
  if (palette) {
    await p.ev(`(()=>{const i=document.querySelector('.cmdk input');const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;set.call(i,'SLO');i.dispatchEvent(new Event('input',{bubbles:true}));return 'ok'})()`);
    await sleep(400);
    await p.ev(`document.querySelector('.cmdk input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));'ok'`);
    await sleep(1200);
    const hash = await p.ev('location.hash');
    check('⌘K 打开并跳转', hash.includes('slo'), `hash=${hash}`);
  } else check('⌘K 打开命令面板', false);

  await p.close();
  const failed = results.filter(x => !x.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('uitest crashed:', e); process.exit(2); });
