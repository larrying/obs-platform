// 批量动作 / Prompt label / Playground 对比与预设：三件事各自的最小闭环
import { start } from '../pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start();
const res = [];
const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = async p => (await fetch(B + '/api/v1' + p)).json();
const post = async (p, body) => { const r = await fetch(B + '/api/v1' + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const open = async (p, ms = 2200) => { await b.nav(`${B}/?t=${Date.now()}#${p}`); await sleep(ms); };
await b.call('browser_resize', { width: 1440, height: 900 });

// ── 1 批量：导出 + 删除（只删自己挑的一条，避免破坏 fixture）────────
const trs = await api('/apm/traces?from=6h&limit=5');
const victim = trs.traces?.[0]?.trace_id;
chk('有可用的链路样本', !!victim, String(victim));
const exp = await post('/batch', { action: 'trace_export', trace_ids: [victim] });
// 任务很快，返回时可能已经是 running（不是断言放宽：关键是 202 + 有 job id + 合法状态）
chk('批量导出：任务创建返回 202 且状态合法',
  exp.status === 202 && ['queued', 'running', 'completed'].includes(exp.body?.job?.status) && !!exp.body?.job?.id,
  JSON.stringify(exp).slice(0, 160));
let job = null;
for (let i = 0; i < 40; i++) { job = (await api('/batch/' + exp.body.job.id))?.job; if (job && (job.status === 'completed' || job.status === 'failed')) break; await sleep(250); }
chk('批量导出：任务完成', job?.status === 'completed', JSON.stringify(job).slice(0, 160));
const csv = await (await fetch(B + '/api/v1/batch/' + exp.body.job.id + '/download')).text();
chk('批量导出：CSV 带表头且含该链路', /trace_id/.test(csv.split('\n')[0]) && csv.includes(victim), csv.slice(0, 100));

const del = await post('/batch', { action: 'trace_delete', trace_ids: [victim] });
let djob = null;
for (let i = 0; i < 40; i++) { djob = (await api('/batch/' + del.body?.job?.id))?.job; if (djob && (djob.status === 'completed' || djob.status === 'failed')) break; await sleep(250); }
const after = await api('/apm/traces?from=6h&limit=1&query=' + encodeURIComponent('trace:' + victim));
chk('批量删除：任务完成且链路真的没了', djob?.status === 'completed' && after.total === 0, JSON.stringify({ djob, total: after.total }).slice(0, 200));

// 页面：行选后批量条出现删除/导出按钮
await open('/apm/traces?panel=table', 2600);
for (let i = 0; i < 40; i++) { if ((await b.ev(`document.querySelectorAll('[data-testid="traces-row-select"]').length`)) > 0) break; await sleep(250); }
await b.ev(`(()=>{document.querySelector('[data-testid="traces-row-select"]')?.click();return 1})()`);
await sleep(400);
const tools = await b.ev(`(()=>({bar:!!document.querySelector('[data-testid="traces-bulk"]'), del:!!document.querySelector('[data-testid="batch-delete"]'), exp:!!document.querySelector('[data-testid="batch-export"]')}))()`);
chk('链路表批量条：删除/导出按钮可见', tools.bar && tools.del && tools.exp, JSON.stringify(tools));

// ── 2 Prompt label ─────────────────────────────────────────────
// 先建一个带正文的版本再打 label（/prompts 里有些只是使用量统计出来的"未注册版本"）
await post('/prompts', { name: 'e2e-bot', version: 'v1', body: '你好 {{name}}', model: 'gpt-4o-mini' });
const prompts = await api('/prompts');
const p0 = (prompts.prompts || []).find(p => p.name === 'e2e-bot');
const v0 = (p0?.versions || []).find(v => v.version === 'v1');
if (p0 && v0) {
  const set = await post('/prompts', { name: p0.name, set_label: 'production', version: v0.version });
  chk('Prompt label：把 production 指向某版本成功', set.status === 200, JSON.stringify(set.body).slice(0, 160));
  const reread = await api('/prompts');
  const row = (reread.prompts || []).find(p => p.name === p0.name);
  const target = (row?.versions || []).find(v => v.version === v0.version);
  chk('Prompt label：重读后该版本带 production', (target?.labels || []).includes('production'), JSON.stringify(target?.labels));
} else {
  chk('Prompt label：有可设置的版本', false, JSON.stringify(prompts).slice(0, 120));
}
await open('/quality?tab=prompts', 2600);
const chips = await b.ev(`document.querySelectorAll('[data-testid="pl-label-chip"]').length`);
const filter = await b.ev(`!!document.querySelector('[data-testid="pl-label-filter"]')`);
chk('Prompt 页：label 徽标与筛选都在', chips > 0 && filter, JSON.stringify({ chips, filter }));

// ── 3 Playground 对比 + 预设 ──────────────────────────────────
await open('/llm/playground', 2400);
await b.call('browser_click', { element: '对比模式', target: '[data-testid="pg-mode-compare"]' });
let cmp = { cols: 0, run: false };
for (let i = 0; i < 20; i++) {
  cmp = await b.ev(`(()=>({cols:document.querySelectorAll('[data-testid^="pg-compare-model-"]').length, run:!!document.querySelector('[data-testid="pg-compare-run"]')}))()`);
  if (cmp.cols > 0) break;
  await sleep(200);
}
chk('Playground：对比模式有模型列与运行按钮', cmp.cols >= 1 && cmp.run, JSON.stringify(cmp));
const presetName = 'e2e-preset-' + Date.now();
const preset = await post('/playground/presets', { name: presetName, prompt: 'hi {{x}}', vars: { x: '1' }, runs: [{ model: 'gpt-4o' }] });
chk('Playground 预设：保存成功', preset.status === 200, JSON.stringify(preset.body).slice(0, 140));
const list = await api('/playground/presets');
chk('Playground 预设：列表里能读到', (list.presets || []).some(p => p.name === presetName), JSON.stringify(list).slice(0, 140));
const bad = await post('/playground/compare', { prompt: 'x', runs: [] });
chk('Playground 对比：0 个模型给 400 中文', bad.status === 400 && /至少一个模型/.test(JSON.stringify(bad.body)), JSON.stringify(bad.body).slice(0, 120));

const cons = await b.call('browser_console_messages', { level: 'error', all: true });
const errs = String(cons.text || '').split('\n').filter(l => /\[ERROR\]/.test(l) && !/favicon/.test(l));
chk('全流程无 console error', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
const failed = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - failed.length}/${res.length} passed`);
b.close();
process.exit(failed.length ? 1 : 0);
