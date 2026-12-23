// 第四批回归：A13 人工评分 / A11 监控器 / A5 Playground / X2 合并 tab / A2 分组
import { start } from '../pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const api = async (p, init) => { const r = await fetch(B + '/api/v1' + p, init); return { code: r.status, body: await r.json().catch(() => null) }; };

await b.call('browser_resize', { width: 1440, height: 900 });

// 数据先决：确保有链路（演示数据可能滑出窗口）
let tr = await api('/apm/traces?from=6h&limit=1');
if (!tr.body?.traces?.length) { await fetch(B + '/api/v1/ingest/selftest', { method: 'POST' }).catch(() => {}); await sleep(2500); tr = await api('/apm/traces?from=6h&limit=1'); }
const tid = tr.body?.traces?.[0]?.trace_id;

// A13：数值分写入 → 读取 → 删除
if (tid) {
  const post = await api('/scores', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trace_id: tid, evaluator: 'latency', score: 0.77, reasoning: 'ui-plan3 人工分' }) });
  chk('A13 人工评分可写入（source=human）', post.code === 200 && post.body?.score?.source === 'human', JSON.stringify(post).slice(0, 160));
  const get = await api(`/scores?trace_id=${encodeURIComponent(tid)}`);
  const human = (get.body?.scores || []).filter(s => s.source === 'human');
  chk('A13 读取包含人工评分', human.length >= 1, human.length);
  if (post.body?.score?.id != null) {
    const del = await api(`/scores?id=${post.body.score.id}`, { method: 'DELETE' });
    const after = await api(`/scores?trace_id=${encodeURIComponent(tid)}`);
    chk('A13 人工评分可删除', del.code === 200 && !(after.body?.scores || []).some(s => s.id === post.body.score.id), del.code);
  }
  // 非法量表：score 超范围必须 400
  const bad = await api('/scores', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trace_id: tid, evaluator: 'latency', score: 5 }) });
  chk('A13 score 越界返回 400', bad.code === 400, bad.code);
}

// A2：group_by 五个维度都能返回 points
for (const g of ['evaluator', 'model', 'prompt_version', 'service', 'namespace', 'all']) {
  const r = await api(`/evaluations/series?from=6h&group_by=${g}`);
  chk(`A2 group_by=${g} 可用`, r.code === 200 && Array.isArray(r.body?.points), JSON.stringify(r.body).slice(0, 100));
}

// A11：监控器 CRUD + run
{
  const name = 'ui-plan3-monitor-' + Date.now();
  const create = await api('/monitors', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, query: 'service:*', every_minutes: 15, evaluators: ['latency'], enabled: true }) });
  chk('A11 监控器可创建', create.code === 200 && create.body?.monitor?.id, JSON.stringify(create.body).slice(0, 160));
  const mid = create.body?.monitor?.id;
  if (mid) {
    const list = await api('/monitors');
    chk('A11 列表可读回', (list.body?.monitors || []).some(m => m.id === mid), (list.body?.monitors || []).length);
    const run = await api(`/monitors/${mid}/run`, { method: 'POST' });
    chk('A11 立即运行返回 {matched,n,scored,errors}',
      run.code === 200 && ['matched', 'n', 'scored', 'errors'].every(k => k in (run.body || {})), JSON.stringify(run.body).slice(0, 160));
    const del = await api(`/monitors?id=${encodeURIComponent(mid)}`, { method: 'DELETE' });
    chk('A11 监控器可删除', del.code === 200, del.code);
  }
  // 非法间隔
  const bad = await api('/monitors', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'x', every_minutes: 2, evaluators: ['latency'] }) });
  chk('A11 every_minutes<5 返回 400', bad.code === 400, bad.code);
}

// A5：Playground（模型已配置时应 200 且带 usage；未配置应 503 + 中文提示）
{
  const r = await api('/playground/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: '用一句话说明 {{topic}}', vars: { topic: '可观测' }, max_tokens: 64 }) });
  if (r.code === 200) {
    chk('A5 Playground 真跑模型（返回 output/usage/成本）',
      typeof r.body?.output === 'string' && r.body?.usage && typeof r.body?.cost_usd === 'number', JSON.stringify(r.body).slice(0, 160));
  } else {
    chk('A5 未配置模型时 503 + 中文提示', r.code === 503 && /配置|模型|key/i.test(JSON.stringify(r.body)), JSON.stringify(r.body).slice(0, 160));
  }
}

// X2：评估中心 4 tab → 3 tab，且旧 URL 可直达
await b.nav(B + '/#/quality'); await sleep(2800);
const tabs = await b.ev(`[...document.querySelectorAll('.tab')].map(x=>x.innerText.replace(/\\n/g,' ').trim())`);
chk('X2 评估中心变为 3 个 tab', tabs.length === 3, JSON.stringify(tabs));
await b.nav(B + '/#/quality?tab=experiments'); await sleep(2400);
const legacy = await b.ev(`(()=>({tabs:[...document.querySelectorAll('.tab')].map(x=>x.innerText.replace(/\\n/g,' ').trim()), seg:[...document.querySelectorAll('.seg button')].map(x=>x.innerText.trim())}))()`);
chk('X2 旧 URL ?tab=experiments 仍可直达（并选中二级）', legacy.tabs.length === 3 && legacy.seg.some(t => /实验/.test(t)), JSON.stringify(legacy).slice(0, 160));

// 新页面可达
await b.nav(B + '/#/llm/playground'); await sleep(2400);
chk('A5 Playground 页可达且有运行按钮', await b.ev(`[...document.querySelectorAll('button')].some(x=>/运行/.test(x.innerText))`), '');
await b.nav(B + '/#/llm/monitors'); await sleep(2200);
const monPage = await b.ev(`(()=>({title:(document.querySelector('.ph-title')?.innerText||'').split('\\n')[0].trim(), tabs:[...document.querySelectorAll('.tab')].map(x=>x.innerText.trim())}))()`);
chk('A11 评估计划页默认打开且可切指标监控', monPage.title === '评估计划' && monPage.tabs.some(t=>/指标监控/.test(t)), JSON.stringify(monPage));

const bad = res.filter(([, ok]) => !ok).map(([n]) => n);
console.log(`\n${res.length - bad.length}/${res.length} passed` + (bad.length ? '\nFAILED: ' + bad.join(', ') : ''));
b.close(); process.exit(bad.length ? 1 : 0);
