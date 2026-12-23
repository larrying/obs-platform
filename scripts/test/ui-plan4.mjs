// 第二批 P0 回归：评估模板 / 评估配置 / 数据集条目 / Score Config / 标注闭环 / 指标监控
import { start } from '../pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const api = async (p, init) => { const r = await fetch(B + '/api/v1' + p, init); return { code: r.status, body: await r.json().catch(() => null) }; };
const J = (x) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(x) });

// P0-1 评估模板
{
  const list = await api('/eval-templates');
  const t = list.body?.templates || [];
  chk('P0-1 内置 2 个模板（quality/hallucination）', t.some(x => x.name === 'quality') && t.some(x => x.name === 'hallucination'), t.map(x => x.name).join(','));
  chk('P0-1 模板带 output_kind 与 vars 字段', t.every(x => 'output_kind' in x && Array.isArray(x.vars)), JSON.stringify(t[0] || {}).slice(0, 120));
  const name = 'p0-tpl-' + Date.now();
  const c1 = await api('/eval-templates', J({ name, prompt: '评估 {{input}} 与 {{output}}，只输出 JSON', output_kind: 'numeric', enabled: true }));
  chk('P0-1 可建模板且自动提取 vars', c1.code === 200 && JSON.stringify(c1.body?.template?.vars || c1.body?.vars || []).includes('input'), JSON.stringify(c1.body).slice(0, 160));
  const c2 = await api('/eval-templates', J({ name, prompt: '第二版 {{input}}', output_kind: 'numeric', enabled: true }));
  const ver = c2.body?.template?.version ?? c2.body?.version;
  chk('P0-1 同名再建 version 递增到 2', ver === 2, JSON.stringify(c2.body).slice(0, 120));
  const bad = await api('/eval-templates', J({ name: name + '-x', prompt: '用 {{secret_token}}', output_kind: 'numeric' }));
  chk('P0-1 非法变量返回 400', bad.code === 400, JSON.stringify(bad.body).slice(0, 120));
}

// P0-2 评估配置扩展
{
  const ok = await api('/evaluator-configs', J({ name: 'truncated', enabled: true, threshold: 0.5, scale: { kind: 'boolean' }, filter: 'service:llm-bot', sampling: 50 }));
  chk('P0-2 filter+sampling 可保存', ok.code === 200, JSON.stringify(ok.body).slice(0, 120));
  const read = await api('/evaluator-configs');
  const ev = (read.body?.evaluators || []).find(x => x.name === 'truncated');
  chk('P0-2 配置可读回', ev?.options?.filter === 'service:llm-bot' && ev?.options?.sampling === 50, JSON.stringify(ev?.options));
  const badFilter = await api('/evaluator-configs', J({ name: 'truncated', enabled: true, threshold: 0.5, scale: { kind: 'boolean' }, filter: 'status:' }));
  chk('P0-2 非法 filter 返回 400', badFilter.code === 400, JSON.stringify(badFilter.body).slice(0, 120));
  const badSample = await api('/evaluator-configs', J({ name: 'truncated', enabled: true, threshold: 0.5, scale: { kind: 'boolean' }, sampling: 200 }));
  chk('P0-2 非法 sampling 返回 400', badSample.code === 400, JSON.stringify(badSample.body).slice(0, 100));
  // 复位，避免影响其它套件（truncated 是全量评估器）
  await api('/evaluator-configs', J({ name: 'truncated', enabled: true, threshold: 0.5, scale: { kind: 'boolean' }, filter: '', sampling: 0 }));
}

// P0-3 数据集条目
{
  const ds = await api('/datasets', J({ name: 'p0-items-' + Date.now() }));
  const dsId = ds.body?.dataset?.id;
  chk('P0-3 可建数据集', !!dsId, JSON.stringify(ds.body).slice(0, 100));
  if (dsId) {
    await api(`/datasets/${dsId}/items/import`, J({ csv: 'input,expected\nq1,a1\nq2,a2' }));
    const items = await api(`/datasets/${dsId}/items`);
    chk('P0-3 CSV 导入后 items 可见（2 条）', (items.body?.items || []).length === 2, JSON.stringify(items.body).slice(0, 160));
    const it = items.body?.items?.[0];
    const patch = await api(`/datasets/${dsId}/items/${it.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expected: '改过的答案' }) });
    const after = await api(`/datasets/${dsId}/items`);
    chk('P0-3 条目可编辑', patch.code === 200 && (after.body?.items || []).some(x => x.id === it.id && x.expected === '改过的答案'), JSON.stringify(patch.body).slice(0, 120));
    const del = await api(`/datasets/${dsId}/items/${it.id}`, { method: 'DELETE' });
    const after2 = await api(`/datasets/${dsId}/items`);
    chk('P0-3 条目可删除（软删 archived）', del.code === 200 && (after2.body?.items || []).some(x => x.id === it.id && x.status === 'archived'), JSON.stringify(del.body).slice(0, 100));
    // 从链路加入
    const tr = await api('/apm/traces?from=6h&limit=1');
    const tid = tr.body?.traces?.[0]?.trace_id;
    if (tid) {
      const add = await api(`/datasets/${dsId}/items`, J({ source_trace_id: tid }));
      const after3 = await api(`/datasets/${dsId}/items`);
      chk('P0-3 可从链路加入条目（source_trace_id 非空）', add.code === 200 && (after3.body?.items || []).some(x => x.source_trace_id === tid), JSON.stringify(add.body).slice(0, 160));
    }
    // 纯文本条目跑模型（未配置 503 / 已配置 200）
    const textItem = (after2.body?.items || []).find(x => x.status === 'active' && !x.source_trace_id);
    if (textItem) {
      const run = await api(`/datasets/${dsId}/items/${textItem.id}/run`, { method: 'POST' });
      chk('P0-3 纯文本条目可跑模型（200 或 503 中文提示）',
        (run.code === 200 && typeof run.body?.item?.last_output === 'string') || (run.code === 503 && /模型|key|配置/i.test(JSON.stringify(run.body))),
        `${run.code} ${JSON.stringify(run.body).slice(0, 120)}`);
    }
  }
}

// P0-4 Score Config 不可变 + archived 字段
{
  // 先落一次基线配置（fresh 环境下默认值不算“已创建”，首配允许指定 kind）
  await api('/evaluator-configs', J({ name: 'latency', enabled: true, threshold: 0.5, scale: { kind: 'numeric', min: 0, max: 1 } }));
  const cur = await api('/evaluator-configs');
  const curKind = (cur.body?.evaluators || []).find(x => x.name === 'latency')?.scale?.kind;
  const other = curKind === 'numeric' ? 'categorical' : 'numeric';
  const change = await api('/evaluator-configs', J({ name: 'latency', enabled: true, threshold: 0.5,
    scale: other === 'numeric' ? { kind: 'numeric', min: 0, max: 1 } : { kind: 'categorical', categories: [{ label: '快', value: 1 }, { label: '慢', value: 0 }] } }));
  chk(`P0-4 改 kind（${curKind}→${other}）返回 409`, change.code === 409, `${change.code} ${JSON.stringify(change.body).slice(0, 100)}`);
  const list = await api('/evaluator-configs');
  const ev = (list.body?.evaluators || [])[0];
  chk('P0-4 配置带 archived 与 description 字段', 'archived' in (ev || {}) && 'description' in (ev || {}), JSON.stringify(Object.keys(ev || {})));
}

// P0-5 标注闭环：next 加锁 + 判定回写评分
{
  const tr = await api('/apm/traces?from=6h&limit=1');
  const tid = tr.body?.traces?.[0]?.trace_id;
  if (tid) {
    // 每次跑用独立队列，避免上一轮留下的已判定条目干扰
    const qname = 'p0-q-' + Date.now();
    const enq = await api('/annotations', J({ queue: qname, trace_id: tid, service: 'llm-bot', reason: 'p0' }));
    chk('P0-5 可入队样本', enq.code === 200 && !!enq.body?.item?.id, `${enq.code} ${JSON.stringify(enq.body).slice(0, 100)}`);
    const n1 = await api(`/annotations?next=1&queue=${encodeURIComponent(qname)}`);
    const n2 = await api(`/annotations?next=1&queue=${encodeURIComponent(qname)}`);
    chk('P0-5 next 加锁：第一次返回条目，第二次不重复同一条',
      !!n1.body?.item?.id && n2.body?.item?.id !== n1.body.item.id,
      `${n1.body?.item?.id} vs ${n2.body?.item?.id}`);
    if (n1.body?.item?.id) {
      const dec = await api(`/annotations/${n1.body.item.id}/decide`, J({ decision: 'pass', note: 'p0 判定' }));
      const sc = await api(`/scores?trace_id=${encodeURIComponent(tid)}`);
      const human = (sc.body?.scores || []).some(s => s.evaluator === 'human_review' && s.source === 'human');
      chk('P0-5 判定回写 human_review 评分', dec.code === 200 && human, `${dec.code} human=${human}`);
    }
  }
}

// P1-6 指标监控
{
  const m = await api('/monitors', J({ kind: 'metric', name: 'p0-err-' + Date.now(), view: 'traces', metric: 'error_rate', window_minutes: 60, comparator: '>', alert_threshold: 0, enabled: true }));
  const mid = m.body?.monitor?.id;
  chk('P1-6 可建指标监控（kind=metric）', m.code === 200 && mid, JSON.stringify(m.body).slice(0, 140));
  if (mid) {
    const run = await api(`/monitors/${mid}/run`, { method: 'POST' });
    chk('P1-6 run 返回 value/threshold/severity',
      run.code === 200 && 'severity' in (run.body || {}) && 'value' in (run.body || {}), JSON.stringify(run.body).slice(0, 160));
    await api(`/monitors?id=${encodeURIComponent(mid)}`, { method: 'DELETE' });
  }
  await b.nav(B + '/#/llm/monitors'); await sleep(2200);
  chk('P1-6 导航文案改为「评估计划」', await b.ev(`document.body.innerText.includes('评估计划') && !document.body.innerText.includes('评估监控器')`), '');
}

const bad = res.filter(([, ok]) => !ok).map(([n]) => n);
console.log(`\n${res.length - bad.length}/${res.length} passed` + (bad.length ? '\nFAILED: ' + bad.join(', ') : ''));
b.close(); process.exit(bad.length ? 1 : 0);
