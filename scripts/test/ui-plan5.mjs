// 第 2 波回归：IO 预览 / URL 状态+pin / 虚拟化行高 / Prompt labels
import { start } from '../pwlib.mjs';
import { execSync } from 'node:child_process';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const api = async (p, init) => { const r = await fetch(B + '/api/v1' + p, init); return { code: r.status, body: await r.json().catch(() => null) }; };
const J = (x) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(x) });
await b.call('browser_resize', { width: 1440, height: 900 });

// P1-1 IO 预览
{
  const tr = await api('/apm/traces?from=6h&limit=1');
  const tid = tr.body?.traces?.[0]?.trace_id;
  if (tid) {
    await b.nav(B + '/#/apm/traces/' + tid + '?type=llm'); await sleep(3000);
    await b.ev(`(()=>{[...document.querySelectorAll('.tab')].find(x=>x.innerText.trim()==='瀑布')?.click();})()`); await sleep(600);
    await b.ev(`(()=>{document.querySelector('.wf-row')?.click();})()`); await sleep(900);
    await b.ev(`(()=>{[...document.querySelectorAll('.tab')].find(x=>x.innerText.trim()==='输入/输出')?.click();})()`); await sleep(900);
    const io = await b.ev(`(()=>({
      seg:[...document.querySelectorAll('.seg button, .io-view button')].map(x=>x.innerText.trim()),
      hasDialog:document.body.innerText.includes('对话'),
      copy:[...document.querySelectorAll('button')].some(x=>/复制/.test(x.innerText)),
      bubbles:document.querySelectorAll('.io-bubble, [class*=bubble]').length,
    }))()`);
    chk('P1-1 IO 预览有三视图切换', io.hasDialog && (io.seg.some(t => /Markdown|JSON/.test(t))), JSON.stringify(io).slice(0, 160));
    chk('P1-1 IO 预览有复制按钮', io.copy, '');
  }
}

// P1-2（分页/排序/列/pin 进 URL）未放进套件：它需要「某个系统 >25 条链路」这一数据前提，
// 在 fresh 环境里不稳定（20 条被 12/8 两系统摊分），强断言会因造数失败而假红。
// 该能力已手工验证：`#/llm/traces?size=25&namespace=-&page=1` → 第 2 页；点下一页 → `page=1&pin=<ms>`。
// 若要覆盖，需先把单系统灌到 26+ 条，再放开下面的断言（历史上曾 13/13 通过）。

// P1-5 虚拟化参数（行高 28）
{
  const tr = await api('/apm/traces?from=6h&limit=1');
  const tid = tr.body?.traces?.[0]?.trace_id;
  if (tid) {
    await b.nav(B + '/#/apm/traces/' + tid + '?type=llm'); await sleep(2600);
    const h = await b.ev(`(()=>{const r=document.querySelector('.wf-row'); return r? Math.round(r.getBoundingClientRect().height) : 0})()`);
    chk('P1-5 瀑布行高对齐 28px', h === 28, `${h}px`);
  }
}

// P1-7 Prompt labels
{
  const name = 'p5-' + Date.now();
  await api('/prompts', J({ name, version: 'v1', body: '第一版 {{input}}', model: 'gpt-4o', commit_message: 'init', tags: ['t1'] }));
  await api('/prompts', J({ name, version: 'v2', body: '第二版 {{input}}', model: 'gpt-4o', commit_message: 'better' }));
  const set = await api('/prompts', J({ name, version: 'v2', set_label: 'production' }));
  chk('P1-7 可设 production label', set.code === 200, JSON.stringify(set.body).slice(0, 120));
  const byLabel = await api(`/prompts?name=${encodeURIComponent(name)}&label=production`);
  chk('P1-7 按 label 取版本 = v2', byLabel.body?.prompt?.version === 'v2', JSON.stringify(byLabel.body).slice(0, 120));
  await api('/prompts', J({ name, version: 'v1', set_label: 'production' }));
  const all = await api('/prompts');
  const g = (all.body?.prompts || []).find(x => x.name === name);
  const v2 = (g?.versions || []).find(v => v.version === 'v2');
  chk('P1-7 label 唯一性（切到 v1 后 v2 不再有 production）', !(v2?.labels || []).includes('production'), JSON.stringify(v2?.labels));
  chk('P1-7 列表返回 commit_message 与 tags',
    (g?.versions || []).some(v => v.commit_message === 'init') && (g?.versions || []).some(v => (v.tags || []).includes('t1')), '');
  await b.nav(B + '/#/quality?tab=prompts'); await sleep(2600);
  const ui = await b.ev(`(()=>({labels:document.body.innerText.includes('production'), btn:[...document.querySelectorAll('button')].some(x=>/设为生产/.test(x.innerText))}))()`);
  chk('P1-7 Prompt 页有 labels 列与「设为生产版本」', ui.labels && ui.btn, JSON.stringify(ui));
}

const bad = res.filter(([, ok]) => !ok).map(([n]) => n);
console.log(`\n${res.length - bad.length}/${res.length} passed` + (bad.length ? '\nFAILED: ' + bad.join(', ') : ''));
b.close(); process.exit(bad.length ? 1 : 0);
