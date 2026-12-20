// AI 可观测 P0/P1/P2 新能力巡检：评估模板、智能体、人工纠错、评分分析 V2 卡片、
// Playground 多轮/存为 Prompt、Prompt 详情/导入导出/受保护 labels、自动化规则。
// 可重复：临时创建的对象在末尾清理；不依赖先前测试状态。
import { start } from '../pwlib.mjs';

const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start();
const res = [];
const chk = (n, ok, d = '') => { res.push([n, !!ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = async (p, opt) => {
  const r = await fetch(B + '/api/v1' + p, opt);
  const txt = await r.text();
  let body; try { body = JSON.parse(txt); } catch { body = txt; }
  return { status: r.status, body };
};
const post = (p, x) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(x) });
const del = p => api(p, { method: 'DELETE' });
const open = async (p, ms = 1900) => { await b.nav(`${B}/?t=${Date.now()}#${p}`); await sleep(ms); };
const setInput = (sel, val) => b.ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)}); if(!el) return false; const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:el.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto,'value').set.call(el, ${JSON.stringify(val)}); el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true})); return true})()`);
const click = sel => b.ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)}); if(!el) return false; el.click(); return true})()`);
const bodyText = async () => String(await b.ev('document.body.innerText'));
const waitText = async (needle, ms = 4000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if ((await bodyText()).includes(needle)) return true; await sleep(150); } return false; };
const stamp = Date.now().toString(36).slice(-6);

await b.call('browser_resize', { width: 1440, height: 900 });
await b.nav(B + '/#/'); await sleep(600);
await b.ev(`(()=>{try{localStorage.removeItem('obs:namespace');localStorage.setItem('obs:win','6h');}catch{} return 1})()`);

// ── 1. 应用与智能体：单入口 + 页内双 Tab ────────────────────────
const allApps = await api('/applications?from=6h&llm=1&limit=500');
const dataNs = String(allApps.body.applications?.[0]?.namespace || '');
if (dataNs) {
  await b.ev(`localStorage.setItem('obs:namespace', ${JSON.stringify(dataNs)})`);
}
await open('/llm/apps?win=6h&size=10', 2400);
const appsTxt = await bodyText();
const ns = String(await b.ev(`localStorage.getItem('obs:namespace')||''`));
const nsq = ns ? `&namespace=${encodeURIComponent(ns)}` : '';
const appsApi = await api('/applications?from=6h&llm=1&limit=500' + nsq);
chk('应用与智能体：单入口页面、应用清单与双 Tab 可见',
  appsTxt.includes('应用与智能体') && appsTxt.includes('应用清单') && appsApi.body.total >= 1
  && await b.ev(`!!document.querySelector('[role="tablist"][aria-label="应用与智能体视图"]') && !!document.querySelector('#ai-entity-tab-apps[aria-selected="true"]') && !!document.querySelector('#ai-entity-tab-agents[aria-selected="false"]')`),
  `total=${appsApi.body.total} text=${appsTxt.slice(0, 100)}`);
chk('应用 Tab：Langfuse 未上报应用字段时按 service 归并说明可见',
  appsTxt.includes('未上报应用字段时按服务归并'), appsTxt.slice(0, 160));

// 切 Tab 必须保留查询参数，且 URL 落到独立深链。
await open('/llm/apps?win=6h&size=10&q=no-such-ai-entity', 1000);
await click('#ai-entity-tab-agents'); await sleep(1000);
const retainedHash = decodeURIComponent(String(await b.ev('location.hash')));
chk('切换智能体 Tab：写入 /llm/agents 且保留 query',
  retainedHash.startsWith('#/llm/agents?') && retainedHash.includes('win=6h') && retainedHash.includes('size=10')
  && retainedHash.includes('q=no-such-ai-entity')
  && await b.ev(`document.querySelector('#ai-entity-tab-agents')?.getAttribute('aria-selected')==='true'`),
  retainedHash);
await click('#ai-entity-tab-apps'); await sleep(700);
const backHash = decodeURIComponent(String(await b.ev('location.hash')));
chk('切回应用 Tab：回到 /llm/apps 且查询参数仍在',
  backHash.startsWith('#/llm/apps?') && backHash.includes('q=no-such-ai-entity')
  && await b.ev(`document.querySelector('#ai-entity-tab-apps')?.getAttribute('aria-selected')==='true'`),
  backHash);

await open('/llm/agents?win=6h&size=10', 2300);
const agentsTxt = await bodyText();
const agApi = await api('/agents?from=6h&limit=500' + nsq);
const agKpi = await b.ev(`(()=>{const k=[...document.querySelectorAll('.kpi')].find(x=>x.querySelector('.kpi-label')?.textContent.trim()==='智能体数'); return k?.querySelector('.kpi-value')?.textContent.trim()||''})()`);
chk('智能体 Tab：总数与接口一致且真实执行单元文案可见',
  Number(agKpi) === agApi.body.total && agentsTxt.includes('智能体运行') && agentsTxt.includes('真实执行单元'),
  `ui=${agKpi} api=${agApi.body.total}`);
chk('智能体 Tab：6 个 KPI 与智能体类型筛选存在',
  ['智能体数', '活跃智能体', '调用', '错误率', 'Token', '会话'].every(k => agentsTxt.includes(k))
  && await b.ev(`!!document.querySelector('[aria-label="智能体类型"]')`));

const agRows0 = await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
if (agApi.body.total > 0) {
  chk('智能体：表格有数据行', agRows0 > 0, agRows0);

  // 搜索：写 URL、按接口收窄、清除后恢复。
  const firstName = String(agApi.body.agents?.[0]?.name || '');
  if (firstName) {
    await setInput('[aria-label="搜索智能体"]', firstName); await sleep(900);
    const searchHash = decodeURIComponent(String(await b.ev('location.hash')));
    const searchApi = await api('/agents?from=6h&limit=500&q=' + encodeURIComponent(firstName) + nsq);
    const searchRows = await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
    chk('智能体：搜索写入 q、行数与接口一致',
      searchHash.includes('q=' + firstName) && searchRows === Math.min(10, searchApi.body.total),
      `${searchHash} rows=${searchRows} api=${searchApi.body.total}`);
    await b.ev(`[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='清除筛选')?.click()`);
    await sleep(800);
    const clearedHash = decodeURIComponent(String(await b.ev('location.hash')));
    chk('智能体：清除筛选移除 q 并恢复列表', !/[?&]q=/.test(clearedHash) && (await b.ev(`document.querySelectorAll('.tbl tbody tr').length`)) > 0, clearedHash);
  }

  // 真实类型筛选：只按真实 agent_type，不把 app_mode 当类型。
  const workflowApi = await api('/agents?from=6h&type=workflow&limit=500' + nsq);
  const wfBtn = await b.ev(`(()=>{const el=[...document.querySelectorAll('[aria-label="智能体类型"] button')].find(x=>x.textContent.trim()==='工作流'); el?.click(); return !!el})()`);
  await sleep(900);
  const workflowHash = decodeURIComponent(String(await b.ev('location.hash')));
  const workflowRows = await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
  const workflowEmpty = (await bodyText()).includes('没有匹配的智能体');
  chk('智能体：类型筛选写入 URL 且与接口结果一致',
    wfBtn && workflowHash.includes('type=workflow')
    && (workflowApi.body.total > 0 ? workflowRows === Math.min(10, workflowApi.body.total) : workflowEmpty),
    `${workflowHash} rows=${workflowRows} api=${workflowApi.body.total}`);
  await b.ev(`[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='清除筛选')?.click()`);
  await sleep(700);

  await b.ev(`document.querySelector('.tbl tbody tr')?.click()`); await sleep(1200);
  const drillHash = decodeURIComponent(String(await b.ev('location.hash')));
  chk('智能体：点行下钻到带 agent 过滤的 LLM 链路', drillHash.includes('/traces') && drillHash.includes('agent:'), drillHash.slice(0, 120));

  // 所属应用链接跳回应用 Tab 并按应用名搜索。
  await open('/llm/agents?win=6h&size=10', 1800);
  const appLink = await b.ev(`(()=>{const el=document.querySelector('.tbl tbody tr .entity-link'); if(!el) return {found:false}; const text=el.textContent.trim(); el.click(); return {found:true,text};})()`);
  await sleep(1300);
  const appLinkHash = String(await b.ev('location.hash'));
  const linkParams = new URLSearchParams(appLinkHash.split('?')[1] || '');
  chk('智能体：所属应用链接跳到应用 Tab 并带 q 过滤',
    appLink.found && appLinkHash.startsWith('#/llm/apps') && linkParams.get('q') === appLink.text
    && await b.ev(`document.querySelector('#ai-entity-tab-apps')?.getAttribute('aria-selected')==='true'`),
    appLinkHash);

  // 越界页码深链要回退到末页，不能停在空表。
  await open('/llm/agents?win=6h&size=10&page=99', 2000);
  for (let i = 0; i < 30; i++) {
    if (await b.ev(`!!document.querySelector('[data-testid="agents-pager"]')`)) break;
    await sleep(200);
  }
  const fallbackHash = decodeURIComponent(String(await b.ev('location.hash')));
  const fallbackRows = await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
  const lastPage = Math.max(1, Math.ceil(agApi.body.total / 10));
  chk('智能体：越界 page 回退到末页且有数据',
    fallbackRows > 0 && (lastPage <= 1 ? !/[?&]page=/.test(fallbackHash) : fallbackHash.includes(`page=${lastPage}`)),
    `${fallbackHash} rows=${fallbackRows} last=${lastPage}`);
} else {
  chk('智能体：空态可读', agentsTxt.includes('当前窗口没有智能体'), agentsTxt.slice(0, 80));
}

// ── 2. 评分分析 V2 新卡片 ──────────────────────────────────────
await open('/score-analytics?win=6h', 2600);
const saTxt = await bodyText();
chk('评分分析 V2：统计摘要 / 时间趋势 / 交叉热力图卡片齐全',
  saTxt.includes('统计摘要') && saTxt.includes('分数时间趋势') && saTxt.includes('评估器交叉热力图'), saTxt.slice(0, 80));
chk('评分分析 V2：统计摘要卡片不被省略号截断',
  await b.ev(`(()=>{const d=[...document.querySelectorAll('.kpi .dim')].filter(x=>/低分/.test(x.innerText)); return d.length>0 && d.every(x=>x.scrollWidth<=x.clientWidth+2);})()`));

// ── 3. 人工纠错（链路详情 IO） ─────────────────────────────────
const tr = (await api('/traces?from=6h&limit=1&query=' + encodeURIComponent('kind:llm'))).body.traces?.[0];
if (tr) {
  await open(`/trace/${tr.trace_id}?type=llm`, 2300);
  const ioBtn = await b.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>/输入\\/输出/.test(x.innerText)); b?.click(); return !!b})()`);
  await sleep(500);
  const editOk = await click('[data-testid="corr-edit-output"]'); await sleep(400);
  chk('人工纠错：链路详情 IO 有「纠错输出」且打开弹窗', ioBtn && editOk && await b.ev(`!!document.querySelector('[data-testid="corr-text"]')`));
  const orig = `修正输出 ${stamp}`;
  await setInput('[data-testid="corr-text"]', orig);
  await setInput('[data-testid="corr-note"]', 'e2e 纠错');
  await click('[data-testid="corr-save"]'); await sleep(900);
  const corrApi = await api(`/corrections?trace_id=${encodeURIComponent(tr.trace_id)}`);
  chk('人工纠错：保存成功、接口可读、页面出现纠错标记',
    corrApi.body.corrections?.some(c => c.field === 'output' && c.corrected === orig && c.note === 'e2e 纠错') &&
    (await bodyText()).includes('输出已人工纠错'));
  await click('[data-testid="corr-edit-output"]'); await sleep(350);
  await click('[data-testid="corr-revert"]'); await sleep(900);
  const corrAfter = await api(`/corrections?trace_id=${encodeURIComponent(tr.trace_id)}`);
  chk('人工纠错：撤销后接口清空且页面标记消失',
    !(corrAfter.body.corrections || []).some(c => c.field === 'output') && !(await bodyText()).includes('输出已人工纠错'));
} else {
  chk('人工纠错：有 LLM 链路可测', false, 'no llm trace');
}

// ── 4. 评估模板：新建 → 试跑 → 绑定选项 → 删除 ─────────────────
await open('/quality?tab=evals', 2400);
const tplName = `e2e_tpl_${stamp}`;
await click('[data-testid="eval-tpl-new"]'); await sleep(400);
await setInput('.modal input[placeholder="如 refund_accuracy"]', tplName);
await setInput('[data-testid="eval-tpl-prompt"]', '你是评审员：请给回答 {{output}} 打分（0-1），只输出 JSON。');
await click('[data-testid="eval-tpl-save"]'); await sleep(1100);
const tplApi = await api('/eval-templates');
const savedTpl = (tplApi.body.templates || []).find(t => t.name === tplName);
chk('评估模板：UI 新建并出现在接口（变量自动提取）', !!savedTpl && savedTpl.vars?.includes('output'), JSON.stringify(savedTpl || {}).slice(0, 120));
if (savedTpl) {
  const testBtn = `[data-testid="eval-tpl-test-${tplName}"]`;
  const clicked = await click(testBtn); await sleep(1000);
  let tDrawer = '';
  for (let i = 0; i < 20; i++) {
    tDrawer = await bodyText();
    if (tDrawer.includes('模板试跑') || tDrawer.includes('试跑失败')) break;
    await sleep(200);
  }
  chk('评估模板：试跑抽屉展示渲染后的 system/user 与未配置 judge 说明',
    clicked && tDrawer.includes('模板试跑') && tDrawer.includes('系统提示词') && tDrawer.includes('用户消息')
    && (tDrawer.includes('尚未配置评审模型') || tDrawer.includes('reasoning') || /评分|结论/.test(tDrawer)), tDrawer.slice(-220));
  await b.ev(`document.querySelector('.drawer .btn')?.click()`); await sleep(300);
  // 评估设置抽屉里的模板绑定下拉
  await click('[data-testid="ev-job-open"]'); await sleep(500);
  const opts = await b.ev(`(()=>{const s=document.querySelector('[data-testid="ev-job-template"]'); return s?[...s.options].map(o=>o.textContent):[]})()`);
  chk('评估模板：评估设置抽屉可选择新建的模板', Array.isArray(opts) && opts.some(t => t.includes(tplName)), JSON.stringify(opts));
  await b.ev(`document.querySelector('.drawer .btn')?.click()`); await sleep(300);
  await b.ev(`window.confirm = () => true`);
  await click(`[data-testid="eval-tpl-del-${tplName}"]`); await sleep(900);
  const tplAfter = await api('/eval-templates');
  chk('评估模板：删除后接口移除', !(tplAfter.body.templates || []).some(t => t.name === tplName));
}

// ── 5. Prompt 详情 / 导出 / 受保护 labels / 导入 ───────────────
const pTmp = `e2e_prompt_${stamp}`;
const pImp = `e2e_import_${stamp}`;
await post('/prompts', { name: pTmp, version: 'v1', body: 'Hello {{name}}', tags: ['e2e'], commit_message: 'init' });
await post('/prompts', { name: pTmp, version: 'v2', body: 'Hello {{name}} v2' });
await open('/quality?tab=prompts', 2300);
await b.ev(`(()=>{const b=[...document.querySelectorAll('button.lnk')].find(x=>x.innerText.trim()===${JSON.stringify(pTmp)}); b?.click(); return !!b})()`); await sleep(900);
const pdTxt = await bodyText();
chk('Prompt 详情：抽屉展示版本正文、导出按钮、受保护 labels 区',
  pdTxt.includes(`Prompt · ${pTmp}`) && await b.ev(`!!document.querySelector('[data-testid="prompt-detail-ver-v2"]')`) &&
  await b.ev(`!!document.querySelector('[data-testid="prompt-export"]')`) && await b.ev(`!!document.querySelector('[data-testid="prompt-protected"]')`));
await click('[data-testid="prompt-protect-production"]'); await sleep(800);
const protApi = await api('/prompt-protected-labels');
chk('受保护 labels：UI 勾选后接口记录 production', (protApi.body.labels?.[pTmp] || []).includes('production'), JSON.stringify(protApi.body.labels || {}));
const blocked = await post('/prompts', { name: pTmp, set_label: 'production', version: 'v2' });
chk('受保护 labels：移动 production 被后端 409 拒绝', blocked.status === 409, `${blocked.status} ${JSON.stringify(blocked.body).slice(0, 80)}`);
await click('[data-testid="prompt-protect-production"]'); await sleep(800);
const unblocked = await post('/prompts', { name: pTmp, set_label: 'production', version: 'v2' });
chk('受保护 labels：解除保护后可移动 production', unblocked.status === 200, `${unblocked.status} ${JSON.stringify(unblocked.body).slice(0, 80)}`);
await b.ev(`document.querySelector('.drawer .btn')?.click()`); await sleep(300);
// 导入 JSON
await click('[data-testid="prompt-import-open"]'); await sleep(350);
await setInput('[data-testid="prompt-import-text"]', '{bad json');
await click('[data-testid="prompt-import-submit"]'); await sleep(500);
chk('Prompt 导入：非法 JSON 在弹窗内报错', await b.ev(`!!document.querySelector('[data-testid="prompt-import-err"]')`) && !!(await bodyText()).match(/不是合法|JSON|Unexpected|Expected/));
const impDoc = JSON.stringify({ name: pImp, versions: [{ version: 'v1', body: 'imported body {{q}}', commit_message: 'from export', labels: ['production'] }] });
await setInput('[data-testid="prompt-import-text"]', impDoc);
await click('[data-testid="prompt-import-submit"]'); await sleep(1100);
const impApi = await api('/prompts?name=' + encodeURIComponent(pImp));
chk('Prompt 导入：合法 JSON 创建 Prompt 与 production label',
  impApi.status === 200 && JSON.stringify(impApi.body).includes(pImp) && JSON.stringify(impApi.body).includes('imported body'), JSON.stringify(impApi.body).slice(0, 120));

// ── 6. Playground：多轮消息 / Schema / 存为 Prompt ─────────────
await open('/llm/playground', 2100);
await click('[data-testid="pg-input-messages"]'); await sleep(300);
await click('[data-testid="pg-msg-add"]'); await sleep(250);
const msgRows = await b.ev(`document.querySelectorAll('[data-testid^="pg-msg-"]').length`);
chk('Playground：多轮消息模式可添加消息且高级 Schema 区存在', msgRows >= 2 && await b.ev(`!!document.querySelector('[data-testid="pg-schema"]') && !!document.querySelector('[data-testid="pg-tools"]')`), msgRows);
await setInput('[data-testid="pg-msg-0"] textarea', '用户问题 e2e');
await setInput('[data-testid="pg-msg-1"] textarea', '历史回答');
await click('[data-testid="pg-save-prompt"]'); await sleep(400);
const pSaveName = `e2e_pg_${stamp}`;
await setInput('.modal input[placeholder="如 refund-bot"]', pSaveName);
await click('[data-testid="pg-save-prompt-submit"]'); await sleep(1000);
const pgApi = await api('/prompts?name=' + encodeURIComponent(pSaveName));
chk('Playground：存为 Prompt 版本成功并可查', pgApi.status === 200 && JSON.stringify(pgApi.body).includes(pSaveName), JSON.stringify(pgApi.body).slice(0, 100));

// ── 7. 自动化：新建 → 启停 → 删除 ─────────────────────────────
await open('/automations', 1800);
const autoName = `e2e_auto_${stamp}`;
await click('[data-testid="auto-new"]'); await sleep(350);
await setInput('.modal input[placeholder^="如 严重告警"]', autoName);
await setInput('.modal input[placeholder^="https://hooks"]', 'http://127.0.0.1:9/hook');
await click('[data-testid="auto-save"]'); await sleep(1000);
const au1 = await api('/automations');
const au = (au1.body.automations || []).find(a => a.name === autoName);
chk('自动化：UI 新建并出现在接口', !!au && au.action?.url === 'http://127.0.0.1:9/hook', JSON.stringify(au || {}).slice(0, 120));
if (au) {
  await click(`[data-testid="auto-toggle-${au.id}"]`); await sleep(700);
  const au2 = await api('/automations');
  const auOff = (au2.body.automations || []).find(a => a.id === au.id);
  chk('自动化：停用开关写入接口', auOff && auOff.enabled === false, JSON.stringify(auOff || {}).slice(0, 100));
  await b.ev(`window.confirm = () => true`);
  await click(`[data-testid="auto-del-${au.id}"]`); await sleep(800);
  const au3 = await api('/automations');
  chk('自动化：删除后接口移除', !(au3.body.automations || []).some(a => a.name === autoName));
}

// ── 清理临时 Prompt / label / 模板 ─────────────────────────────
for (const name of [pTmp, pImp, pSaveName]) {
  for (const v of ['v1', 'v2']) await del(`/prompts/${encodeURIComponent(name)}/${encodeURIComponent(v)}`);
}
await del('/prompt-protected-labels?name=' + encodeURIComponent(pTmp)).catch(() => {});
await post('/prompt-protected-labels', { name: pTmp, labels: [] });

const errs = await b.call('browser_console_messages', { level: 'error' });
const errTxt = String(errs?.text || '');
const mErr = /Errors:\s*(\d+)/.exec(errTxt);
chk('全流程无 console error', (mErr ? Number(mErr[1]) : 0) === 0, errTxt.slice(0, 200));
const bad = res.filter(x => !x[1]);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
await b.close();
process.exit(bad.length ? 1 : 0);
