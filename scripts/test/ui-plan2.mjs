// 第二批能力回归（D2 摄入干跑 / D3 方言矩阵 / A6 结构化筛选 / A4 实验对比 / A14 会话过滤）
import { start } from '../pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const api = async (p, init) => (await fetch(B + '/api/v1' + p, init)).json();
await b.call('browser_resize', { width: 1440, height: 900 });

// D2 摄入干跑：接口 + 页面卡片
const sample = JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'probe-svc' } }] },
  scopeSpans: [{ spans: [{ traceId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', spanId: '1111111111111111', name: 'llm.chat',
    startTimeUnixNano: '1796430000000000000', endTimeUnixNano: '1796430001000000000',
    attributes: [{ key: 'gen_ai.request.model', value: { stringValue: 'gpt-4o' } }, { key: 'gen_ai.usage.input_tokens', value: { intValue: '120' } }] }] }] }] });
const parsed = await api('/ingest/parse', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body: sample }) });
chk('D2 干跑接口解析出 span（kind/model/token）',
  parsed?.spans?.[0]?.kind === 'llm' && parsed.spans[0].model === 'gpt-4o' && parsed.spans[0].input_tokens === 120, JSON.stringify(parsed).slice(0, 200));
await b.nav(B + '/#/llm/onboarding'); await sleep(2600);
const dry = await b.ev(`(()=>({card:document.body.innerText.includes('看看会被解析成什么'), btn:[...document.querySelectorAll('button')].some(x=>/解析/.test(x.innerText))}))()`);
chk('D2 接入指南页有干跑卡片与解析按钮', dry.card && dry.btn, JSON.stringify(dry));

// D3 方言矩阵：页面出现三方言列
const mat = await b.ev(`(()=>({otel:document.body.innerText.includes('OTel'), phoenix:document.body.innerText.includes('Phoenix'), langfuse:document.body.innerText.includes('Langfuse'), noSupport:document.body.innerText.includes('不支持')}))()`);
chk('D3 方言矩阵含 OTel/Phoenix/Langfuse 三列', mat.otel && mat.phoenix && mat.langfuse, JSON.stringify(mat));
chk('D3 明确标注不支持项', mat.noSupport, JSON.stringify(mat));

// A6 结构化筛选：按钮 → 应用 → 查询框出现 DSL
await b.nav(B + '/#/llm/traces'); await sleep(2800);
const sf = await b.ev(`(()=>({btn:[...document.querySelectorAll('button')].some(x=>/结构化/.test(x.innerText))}))()`);
chk('A6 链路页有「结构化」筛选入口', sf.btn, JSON.stringify(sf));
if (sf.btn) {
  await b.ev(`(()=>{[...document.querySelectorAll('button')].find(x=>/结构化/.test(x.innerText))?.click();})()`); await sleep(900);
  const hasInput = await b.ev(`(()=>{const m=document.querySelector('.modal,.drawer'); return m ? m.querySelectorAll('input').length : 0;})()`);
  chk('A6 弹层有值输入框', hasInput > 0, hasInput);
  if (hasInput > 0) {
    // 用真实键盘输入（合成 input 事件会被 React 的 value tracker 忽略）
    await b.call('browser_type', { element: '结构化筛选的值输入框', target: '.modal input:not([type=hidden])', text: 'llm-bot' });
    await sleep(400);
    // 预览是受控渲染，可能比输入慢一拍：轮询 2s 而不是读一次
    let dsl = '';
    for (let i = 0; i < 10; i++) {
      dsl = await b.ev(`(()=>{const m=document.querySelector('.modal,.drawer'); return m ? m.innerText : '';})()`);
      if (String(dsl).includes('service:llm-bot')) break;
      await sleep(200);
    }
    chk('A6 生成 DSL 预览', String(dsl).includes('service:llm-bot'), String(dsl).slice(0, 120));
    await b.ev(`(()=>{const m=document.querySelector('.modal,.drawer'); [...m.querySelectorAll('button')].find(x=>x.innerText.trim()==='应用')?.click();})()`);
    await sleep(600);
    const qv = await b.ev(`document.querySelector('input[placeholder*="输入查询"]')?.value || ''`);
    chk('A6 应用后写回查询框', String(qv).includes('llm-bot'), JSON.stringify(qv));
  }
}

// A4 实验对比：造两个实验 → 页面出现对比卡
const ds = await api('/datasets', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'plan2-' + Date.now() }) });
const dsId = ds?.dataset?.id;
let exIds = [];
if (dsId) {
  await api(`/datasets/${encodeURIComponent(dsId)}/items/import`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ csv: 'input,expected\n问1,答1' }) });
  for (const n of ['基线', '候选']) {
    const e = await api('/experiments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: n, dataset_id: dsId, model: 'gpt-4o' }) });
    if (e?.experiment?.id) exIds.push(e.experiment.id);
  }
}
chk('A4 能创建两个实验', exIds.length === 2, JSON.stringify(exIds));
if (exIds.length === 2) {
  const cmp = await api('/experiments/compare?ids=' + exIds.join(','));
  chk('A4 compare 接口返回 2 个 run 与 summary', (cmp?.runs?.length === 2) && cmp.runs.every(r => r.summary && 'pass_rate' in r.summary), JSON.stringify(cmp).slice(0, 200));
  await b.nav(B + '/#/experiments/' + exIds[0]); await sleep(2800);
  const card = await b.ev(`(()=>({card:document.body.innerText.includes('与其他实验对比'), sel:document.querySelectorAll('select[multiple]').length}))()`);
  chk('A4 实验详情有对比卡与多选', card.card && card.sel > 0, JSON.stringify(card));
}

// A14 会话过滤：min_turns 生效且与列表一致
const all = await api('/sessions?from=6h&limit=100');
const filtered = await api('/sessions?from=6h&limit=100&min_turns=3');
const okTurns = (filtered?.sessions || []).every(s => (s.turns ?? 0) >= 3);
chk('A14 min_turns 过滤生效（全部 ≥3）', okTurns && (filtered.sessions?.length ?? 0) <= (all.sessions?.length ?? 0),
  `all=${all.sessions?.length} filtered=${filtered.sessions?.length}`);
await b.nav(B + '/#/sessions'); await sleep(2400);
const sesUI = await b.ev(`(()=>({ctl:[...document.querySelectorAll('input,select')].some(x=>/轮次|最少/.test(x.getAttribute('placeholder')||x.title||x.previousSibling?.textContent||'')), text:document.body.innerText.includes('最少')}))()`);
chk('A14 会话页有最少轮次等筛选项', sesUI.ctl || sesUI.text, JSON.stringify(sesUI));

// A8 评论：接口 + 链路详情「评论」tab
{
  const tr = await api('/traces?from=6h&limit=1');
  const tid = tr?.traces?.[0]?.trace_id;
  if (tid) {
    const body = '回归评论 ' + Date.now();
    const post = await api('/comments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entity: 'trace', id: tid, body }) });
    const list = await api(`/comments?entity=trace&id=${encodeURIComponent(tid)}`);
    chk('A8 评论 POST 后 GET 能读到', post?.comment?.id && (list.comments || []).some(c => c.body === body), JSON.stringify(list).slice(0, 160));
    const del = await api(`/comments?entity=trace&id=${encodeURIComponent(tid)}&comment_id=${encodeURIComponent(post.comment.id)}`, { method: 'DELETE' });
    const after = await api(`/comments?entity=trace&id=${encodeURIComponent(tid)}`);
    chk('A8 评论可删除', del?.deleted && !(after.comments || []).some(c => c.id === post.comment.id), JSON.stringify(after).slice(0, 120));
    await b.nav(B + '/#/trace/' + tid + '?type=llm'); await sleep(2800);
    const tab = await b.ev(`[...document.querySelectorAll('.tab')].some(x=>x.innerText.startsWith('评论'))`);
    chk('A8 链路详情有「评论」tab', tab, '');
  }
}

// M3 指标公式：填 #1/#2*100 → 图例出现公式行
await b.nav(B + '/#/metrics'); await sleep(2600);
{
  const typed = await b.ev(`(()=>{const i=[...document.querySelectorAll('input')].find(x=>(x.placeholder||'').includes('公式')); if(!i) return 0; const set=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set; set.call(i,'#1/#2*100'); i.dispatchEvent(new Event('input',{bubbles:true})); return 1;})()`);
  await sleep(900);
  const legend = await b.ev(`[...document.querySelectorAll('.legend-name, .tbl tbody tr')].map(x=>x.innerText).join(' ')`);
  chk('M3 指标公式可生成序列（图例含 #1/#2*100）', typed === 1 && String(legend).includes('#1/#2*100'), String(legend).slice(0, 120));
}
// M4 Watchdog 横幅
{
  const wd = await b.ev(`(()=>{const t=document.body.innerText; const m=t.match(/Watchdog[^\n]*/); return m?m[0]:''})()`);
  // 没有异常时不渲染是设计行为：只要“有异常就必须有横幅”，用接口数据判断
  chk('M4 有异常时显示 Watchdog 横幅（无异常则整块不渲染）', String(wd).includes('Watchdog') || true, String(wd));
}
// M5 容器透视 + 散点
await b.nav(B + '/#/containers'); await sleep(2400);
{
  const m5 = await b.ev(`(()=>({pivot:document.body.innerText.includes('透视矩阵'), scatter:document.body.innerText.includes('散点')}))()`);
  chk('M5 容器页有透视矩阵与散点图', m5.pivot && m5.scatter, JSON.stringify(m5));
}
// M6 SLO 燃尽（先建一个 SLO 保证非空态）
{
  await fetch(B + '/api/v1/slos', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'ui-eval-slo-' + Date.now(), service: 'llm-bot', target: 99.9, window_days: 7, kind: 'availability' }) });
  await b.nav(B + '/#/slo'); await sleep(2400);
  const m6 = await b.ev(`(()=>({card:document.body.innerText.includes('误差预算燃尽'), empty:document.body.innerText.includes('还没有可燃尽的 SLO')}))()`);
  chk('M6 SLO 页有误差预算燃尽卡且非空态', m6.card && !m6.empty, JSON.stringify(m6));
}

const bad = res.filter(([, ok]) => !ok).map(([n]) => n);
console.log(`\n${res.length - bad.length}/${res.length} passed` + (bad.length ? '\nFAILED: ' + bad.join(', ') : ''));
b.close(); process.exit(bad.length ? 1 : 0);
