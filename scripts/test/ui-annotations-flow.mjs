// 标注队列（/#/annotations）完整交互闭环。
//
// 覆盖：接口造样本（幂等）→ 队列里能看到 → 「通过」判定 + human 评分回写 + 进度变化 →
//       第二条「判失败」+ 复核备注回读 → 「下一条」领取（FIFO + 我锁定）→ 全程无 console error。
//
// 依赖接口（字段均已对照 server/internal/api/annotations.go 确认）：
//   GET  /api/v1/apm/traces?from=24h&limit=200      → { traces:[{ trace_id, ... }], total }
//   POST /api/v1/annotations                    ← { queue, trace_id, reason }；→ { item:{ id, queue,
//                                                    trace_id, reason, status:'pending', locked_by_me } }
//   GET  /api/v1/annotations?status=...         → { items:[{ id, trace_id, reason, status, note,
//                                                    decided_by, created_ms, locked_by_me,
//                                                    locked_until_ms }], queues, progress:{ total,
//                                                    pending, pass, fail } }
//   POST /api/v1/annotations/{id}/decide        ← { decision:'pass'|'fail', note }；→ { item,
//                                                    score_written, score_warn }
//   GET  /api/v1/annotations?next=1             （页面「下一条」按钮用；本脚本用列表复算 FIFO 队首）
//   GET  /api/v1/evaluations/scores?evaluator=human_review&from=24h&limit=500
//                                               → { scores:[{ trace_id, evaluator, score, label,
//                                                    source:'human', reasoning, run_id, threshold }] }
//   （判定回写的评分没有 POST 接口：handleAnnotationDecide 内部调用 writeHumanReviewScore 落库，
//     只能从上面的 GET 读回来 —— 断言口径就是"点按钮后 GET 里出现 source=human 的评分"。）
//
// 幂等：标注队列没有删除接口，所以每次运行用本次唯一的 reason 定位自己的行；trace_id 优先取
// 「还没进过队列」的链路，实在没有就复用一条 —— 后端 INSERT ... ON CONFLICT(queue,trace_id)
// 会把它重置成 pending，重复跑不会报错。
import { start } from '../pwlib.mjs';

const B = (process.env.BASE ?? process.argv[2] ?? 'http://127.0.0.1:18700').replace(/\/$/, '');
const STEP_MS = 60_000;      // 每一步（导航 / 取数 / 页面求值）的硬超时
const QUEUE = 'default';     // 与链路详情页「加入标注队列」同一个队列
const STAMP = Date.now().toString(36);
const R1 = `e2e-ann-${STAMP}-1`;
const R2 = `e2e-ann-${STAMP}-2`;
const R3 = `e2e-ann-${STAMP}-3`;
const R4 = `e2e-ann-${STAMP}-4`;
const NOTE = `e2e 复核 ${STAMP}：工具调用参数不完整，需要补必填字段`;

const b = await start();
const res = [];
const chk = (n, ok, d = '') => { res.push([n, !!ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const withTimeout = (p, label) => {
  let timer;
  const guard = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`超时 ${STEP_MS}ms：${label}`)), STEP_MS); });
  return Promise.race([p, guard]).finally(() => clearTimeout(timer));
};
const ev = (fn, label = 'browser_evaluate') => withTimeout(b.ev(fn), label);
const goto = async (hash, wait = 2400) => {
  await withTimeout(b.nav(`${B}/?t=${Date.now()}#${hash}`), 'navigate ' + hash);
  await sleep(wait);
};
const req = async (path, body) => {
  const opt = body === undefined
    ? { signal: AbortSignal.timeout(STEP_MS) }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(STEP_MS) };
  const r = await fetch(B + '/api/v1' + path, opt);
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON：原文留在 text 里给失败信息 */ }
  return { status: r.status, body: json, text };
};
const getJson = async path => (await req(path)).body;
const waitFor = async (fn, label, ms = 9000, step = 300) => {
  const t0 = Date.now();
  let v;
  while (Date.now() - t0 < ms) { v = await fn(); if (v) return v; await sleep(step); }
  return v;
};

// ── 页面探针 ────────────────────────────────────────────────
// 行定位用「入队原因」：每次运行唯一，不会和别的套件/历史样本的行混在一起。
const rowJs = needle => `(()=>{const tr=[...document.querySelectorAll('.tbl tbody tr')].find(x=>x.innerText.includes(${JSON.stringify(needle)}));
  if(!tr)return null;
  return {link:(tr.querySelector('a')||{}).textContent?.trim()||'',
    pills:[...tr.querySelectorAll('.pill')].map(p=>p.textContent.trim()),
    disabled:[...tr.querySelectorAll('button')].filter(x=>x.disabled).map(x=>x.textContent.trim()),
    text:tr.innerText.replace(/\\s+/g,' ').slice(0,220)}})()`;
// 空列表时 tbody 里会有一个占位行（没有 trace 链接），数行/取首行都要跳过它
const firstRowJs = `(()=>{const tr=[...document.querySelectorAll('.tbl tbody tr')].find(x=>x.querySelector('a'));
  if(!tr)return null;
  return {link:(tr.querySelector('a')||{}).textContent?.trim()||'',
    pills:[...tr.querySelectorAll('.pill')].map(p=>p.textContent.trim()),
    text:tr.innerText.replace(/\\s+/g,' ').slice(0,160)}})()`;
const waitRow = (reason, ms = 10_000) => waitFor(async () => (await ev(rowJs(reason))) || false, 'row ' + reason, ms);
const rowCount = () => ev(`[...document.querySelectorAll('.tbl tbody tr')].filter(tr=>tr.querySelector('a')).length`);
const firstRow = () => ev(firstRowJs);
// toast 会堆叠：取最后一个（body 里后插入的），否则会读到上一条残留的提示
const toastText = () => ev(`(()=>{const t=[...document.querySelectorAll('.toast')];
  return t.length?(t[t.length-1].textContent||''):''})()`, 'toast');
const awaitToast = re => waitFor(async () => { const t = await toastText(); return re.test(t) ? t : false; }, 'toast ' + re, 7000);
const cardSub = title => ev(`(()=>{const c=[...document.querySelectorAll('.card')].find(x=>(x.querySelector('.card-title')||{}).textContent===${JSON.stringify(title)});
  return c?((c.querySelector('.card-sub')||{}).textContent||''):''})()`, 'card ' + title);
const clickRowBtn = (reason, label) => ev(`(()=>{const tr=[...document.querySelectorAll('.tbl tbody tr')].find(x=>x.innerText.includes(${JSON.stringify(reason)}));
  if(!tr)return 'no-row';
  const btn=[...tr.querySelectorAll('button')].find(x=>x.textContent.trim()===${JSON.stringify(label)});
  if(!btn)return 'no-btn';
  if(btn.disabled)return 'disabled';
  btn.click();return 'ok'})()`, 'click ' + label);
// 状态筛选（待复核 / 已通过 / 已判失败 / 全部）在 .queryrow .seg 里
const clickSeg = label => ev(`(()=>{const s=[...document.querySelectorAll('.queryrow .seg button')].find(x=>x.textContent.trim()===${JSON.stringify(label)});
  if(!s)return 'no-seg';
  s.click();return 'ok'})()`, 'seg ' + label);
const setVal = (sel, val) => ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});
  if(!el)return 'no-el';
  const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
  const set=Object.getOwnPropertyDescriptor(proto,'value').set;
  set.call(el, ${JSON.stringify(val)});
  el.dispatchEvent(new Event('input',{bubbles:true}));
  el.dispatchEvent(new Event('change',{bubbles:true}));
  return 'ok'})()`, 'set ' + sel);

let fatal = '';
try {
  // ── 0. 前置：真实链路 + 幂等入队 ───────────────────────────
  const traces = await getJson('/apm/traces?from=24h&limit=200');
  const ids = (traces?.traces || []).map(t => t.trace_id).filter(Boolean);
  chk('前置：24h 内有真实链路可以造标注样本', ids.length > 0, `total=${traces?.total} ids=${ids.length}`);
  if (ids.length === 0) throw new Error('没有可用链路：/api/v1/apm/traces?from=24h 返回 0 条');

  const allNow = await getJson('/annotations?status=all');
  const queued = new Set((allNow?.items || []).map(x => x.trace_id));
  const used = new Set();
  // 优先「没进过队列」的链路；都不够时复用 —— upsert 会把状态重置成 pending，断言不受影响
  const pick = () => {
    const id = ids.find(x => !queued.has(x) && !used.has(x)) ?? ids.find(x => !used.has(x)) ?? ids[0];
    used.add(id);
    return id;
  };
  const t1 = pick();
  const t2 = pick();
  const enqueue = (traceId, reason) => req('/annotations', { queue: QUEUE, trace_id: traceId, reason });
  const itemOf = async reason => ((await getJson('/annotations?status=all'))?.items || []).find(x => x.reason === reason);

  const e1 = await enqueue(t1, R1);
  chk('POST /api/v1/annotations 入队样本（返回 status=pending，字段回显）',
    e1.status === 200 && e1.body?.item?.status === 'pending' && e1.body.item.trace_id === t1 && e1.body.item.queue === QUEUE,
    `http=${e1.status} ${JSON.stringify(e1.body).slice(0, 200)}`);
  // 幂等：同一条 (queue, trace_id) 再入队一次不报错，也不会在队列里多出一行
  const e1again = await enqueue(t1, R1);
  const dupRows = ((await getJson('/annotations?status=all'))?.items || []).filter(x => x.queue === QUEUE && x.trace_id === t1).length;
  chk('重复入队同一 trace 幂等（不报错、队列不重复建行）',
    e1again.status === 200 && dupRows === 1, `http=${e1again.status} rows=${dupRows}`);

  // ── 1. 队列页显示这条样本 ─────────────────────────────────
  await goto('/annotations');
  const row1 = await waitRow(R1);
  chk('/#/annotations 队列里出现刚入队的样本（行 + 状态=待复核 + 队列名）',
    !!row1 && row1.pills.includes('待复核') && row1.text.includes('默认队列'),
    JSON.stringify(row1).slice(0, 220));

  // ── 2. 判定「通过」：状态 / 计数 / human 评分 ─────────────
  const progBefore = (await getJson('/annotations'))?.progress || {};
  const rowsBefore = await rowCount();

  const passClick = await clickRowBtn(R1, '通过');
  const passToast = await awaitToast(/已标记通过/);
  chk('点「通过」有判定反馈', passClick === 'ok' && /已标记通过/.test(String(passToast)),
    `click=${passClick} toast=${passToast}`);
  chk('判定通过同时把结论写回评分（提示「已写回评分」，没有 score_warn 失败提示）',
    /已写回评分/.test(String(passToast)) && !/写回评分失败/.test(String(passToast)), String(passToast));

  const it1 = await itemOf(R1);
  chk('接口里样本、状态变为 pass（decided_by 已记录）',
    it1?.status === 'pass' && !!it1.decided_by, JSON.stringify(it1).slice(0, 240));

  const score1 = await waitFor(async () => {
    const s = await getJson('/evaluations/scores?evaluator=human_review&from=24h&limit=500');
    return (s?.scores || []).find(x => x.trace_id === t1) || false;
  }, 'human score t1');
  chk('GET /api/v1/evaluations/scores 出现 source=human 的评分（human_review / 1 / pass / 阈值 0.5）',
    !!score1 && score1.source === 'human' && score1.evaluator === 'human_review' && score1.score === 1
      && score1.label === 'pass' && score1.threshold === 0.5,
    JSON.stringify(score1).slice(0, 260));
  chk('人工评分带 annotation:<样本 id> 的 run_id 与「人工复核」归因',
    !!score1 && /^annotation:/.test(String(score1.run_id)) && /人工复核/.test(String(score1.reasoning)),
    JSON.stringify({ run_id: score1?.run_id, reasoning: score1?.reasoning }).slice(0, 200));

  // 行从「待复核」列表消失（默认筛选就是待复核）。注意加载中是 skeleton（没有 .tbl 行），
  // 必须等到行数真的变成 rowsBefore-1，否则会在 skeleton 期间误判为“行已消失”。
  const gone = await waitFor(async () => {
    const s = await ev(`(()=>{const rows=[...document.querySelectorAll('.tbl tbody tr')].filter(tr=>tr.querySelector('a'));
      return {n:rows.length, hasRow:rows.some(x=>x.innerText.includes(${JSON.stringify(R1)}))}})()`, 'pending list after pass');
    return s && s.n === rowsBefore - 1 && !s.hasRow ? s : false;
  }, 'row1 gone');
  chk('判定通过后该行离开「待复核」列表（行数 -1）',
    !!gone && gone.n === rowsBefore - 1, `before=${rowsBefore} ${JSON.stringify(gone)}`);

  const progAfter = (await getJson('/annotations'))?.progress || {};
  chk('进度计数随判定变化（pending -1 / pass +1）',
    progAfter.pending === progBefore.pending - 1 && progAfter.pass === progBefore.pass + 1,
    `before=${JSON.stringify(progBefore)} after=${JSON.stringify(progAfter)}`);
  const uiProg = await waitFor(async () => {
    const t = await cardSub('复核进度');
    return t.includes(`通过 ${progAfter.pass}`) && t.includes(`待复核 ${progAfter.pending}`) ? t : false;
  }, 'ui progress');
  chk('「复核进度」卡片数字 = 接口 progress（通过 / 待复核）', !!uiProg, String(uiProg).slice(0, 200));

  // 状态切换后在「已通过」里能看到它，且「通过」按钮已禁用
  await clickSeg('已通过');
  const passedRow = await waitRow(R1);
  chk('「已通过」筛选里该行状态 = 通过（「通过」按钮已禁用）',
    !!passedRow && passedRow.pills.includes('通过') && passedRow.disabled.includes('通过'),
    JSON.stringify(passedRow).slice(0, 220));

  // ── 3. 第二条：判失败 + 复核备注 ──────────────────────────
  await clickSeg('待复核');
  const e2 = await enqueue(t2, R2);
  chk('入队第二条样本（判失败用，幂等接口不报错）',
    e2.status === 200 && e2.body?.item?.trace_id === t2, `http=${e2.status} ${JSON.stringify(e2.body).slice(0, 160)}`);
  // 页面不轮询，重新进一次拿最新队列（同时把筛选重置回「待复核」）
  await goto('/annotations');
  const row2 = await waitRow(R2);
  chk('队列里出现第二条待复核样本', !!row2 && row2.pills.includes('待复核'), JSON.stringify(row2).slice(0, 220));

  const typed = await setVal('input[placeholder*="复核备注"]', NOTE);
  const noteVal = await ev(`(document.querySelector('input[placeholder*="复核备注"]')||{}).value`);
  chk('复核备注输入框能收到输入（受控组件回填一致）', typed === 'ok' && noteVal === NOTE, `set=${typed} value=${noteVal}`);

  const rowsBefore2 = await rowCount();
  const failClick = await clickRowBtn(R2, '判失败');
  const failToast = await awaitToast(/已标记失败/);
  chk('点「判失败」有判定反馈', failClick === 'ok' && /已标记失败/.test(String(failToast)),
    `click=${failClick} toast=${failToast}`);
  const it2 = await itemOf(R2);
  chk('判失败落库：status=fail + 复核备注（note）回读一致 + 记录判定人',
    it2?.status === 'fail' && it2.note === NOTE && !!it2.decided_by,
    JSON.stringify(it2).slice(0, 260));
  const score2 = await waitFor(async () => {
    const s = await getJson('/evaluations/scores?evaluator=human_review&from=24h&limit=500');
    return (s?.scores || []).find(x => x.trace_id === t2) || false;
  }, 'human score t2');
  chk('判失败写回 human 评分（0 / fail）且复核备注进了 reasoning',
    !!score2 && score2.source === 'human' && score2.score === 0 && score2.label === 'fail'
      && String(score2.reasoning).includes(NOTE),
    JSON.stringify(score2).slice(0, 260));

  // 判完最后一条后样本列表可能为空，备注输入框会随列表卸载；两种都算已清空
  const noteCleared = await waitFor(async () => {
    const v = await ev(`(()=>{const el=document.querySelector('input[placeholder*="复核备注"]'); return el ? el.value : 'gone'})()`);
    return v === '' || v === 'gone' ? v : false;
  }, 'note cleared', 6000);
  chk('判定成功后备注输入框清空（备注已随判定提交）', noteCleared === '' || noteCleared === 'gone', String(noteCleared));
  const gone2 = await waitFor(async () => {
    const s = await ev(`(()=>{const rows=[...document.querySelectorAll('.tbl tbody tr')].filter(tr=>tr.querySelector('a'));
      return {n:rows.length, hasRow:rows.some(x=>x.innerText.includes(${JSON.stringify(R2)}))}})()`, 'pending list after fail');
    return s && s.n === rowsBefore2 - 1 && !s.hasRow ? s : false;
  }, 'row2 gone');
  chk('判定失败后该行同样离开「待复核」列表',
    !!gone2 && gone2.n === rowsBefore2 - 1, `before=${rowsBefore2} ${JSON.stringify(gone2)}`);
  await clickSeg('已判失败');
  const failedRow = await waitRow(R2);
  chk('「已判失败」筛选里该行状态 = 失败（「判失败」按钮已禁用）',
    !!failedRow && failedRow.pills.includes('失败') && failedRow.disabled.includes('判失败'),
    JSON.stringify(failedRow).slice(0, 220));

  // ── 4. 「下一条」：领取（先进先出）+ 我锁定 ────────────────
  await clickSeg('待复核');
  // 两条待复核：R3 较旧（FIFO 队首）、R4 较新（表格首行）—— 领取后首行应该从 R4 那行换到 R3 那行
  const t3 = pick();
  const t4 = pick();
  const e3 = await enqueue(t3, R3);
  await sleep(40);  // 两条的 created_ms 必须不同：FIFO 队首与表格首行才分得开
  const e4 = await enqueue(t4, R4);
  chk('再入队两条待复核样本（「下一条」需要可领取的样本）',
    e3.status === 200 && e4.status === 200 && e3.body?.item?.trace_id === t3 && e4.body?.item?.trace_id === t4,
    `http=${e3.status}/${e4.status} traces=${t3}/${t4}`);
  await goto('/annotations');
  const beforeFirst = await waitFor(async () => (await firstRow()) || false, 'first row before claim', 6000);
  // 紧贴点击再取一次 pending（缩小“某把锁刚好过期”的窗口），按后台 next=1 的规则复算队首：
  // status=pending、跳过仍有效的租约、created_ms 升序（id 升序兜底）
  const pend = (await getJson('/annotations?status=pending'))?.items || [];
  const nowMs = Date.now();
  const claimable = pend.filter(x => !(x.locked_until_ms > nowMs))
    .sort((a, b) => (a.created_ms - b.created_ms) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const expected = claimable[0];
  const capped = pend.length >= 500;  // 列表上限 500：队首可能不在返回里，这时只断言领取与锁定
  chk('「下一条」前置：队列里有可领取（未锁定）的待复核样本',
    claimable.length > 0, `pending=${pend.length} claimable=${claimable.length}`);
  const nextClick = await ev(`(()=>{const btn=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='下一条');
    if(!btn)return 'no-btn';
    if(btn.disabled)return 'disabled';
    btn.click();return 'ok'})()`, 'click 下一条');
  const nextToast = await awaitToast(/已领取/);
  const claimedSuffix = (/已领取\s+(\S+?)（/.exec(String(nextToast)) || [])[1] || '';
  chk('点「下一条」领取到样本并给出反馈（toast 带 trace 尾号）',
    nextClick === 'ok' && /已领取/.test(String(nextToast)) && claimedSuffix.length >= 6,
    `click=${nextClick} toast=${nextToast}`);

  const afterFirst = await waitFor(async () => {
    const f = await firstRow();
    return f && f.link === claimedSuffix ? f : false;
  }, 'first row claimed');
  chk('队列当前样本切到刚领取的那条（表格首行 = 领取到的 trace 尾号）并标「我锁定」',
    !!afterFirst && afterFirst.pills.some(p => /我锁定/.test(p)),
    `before=${JSON.stringify(beforeFirst)} after=${JSON.stringify(afterFirst)}`);
  chk('领取把游标移到 FIFO 队首（队里有多条可领取时首行确实换了）',
    claimable.length < 2 || (afterFirst?.link === claimedSuffix && beforeFirst?.link !== afterFirst?.link),
    `before=${beforeFirst?.link} after=${afterFirst?.link} claimed=${claimedSuffix} claimable=${claimable.length}`);

  const claimedItem = ((await getJson('/annotations?status=pending'))?.items || []).find(x => x.trace_id.endsWith(claimedSuffix));
  chk('接口确认该样本被本次领取锁定（locked_by_me=true 且租约未过期）',
    !!claimedItem && claimedItem.locked_by_me === true && claimedItem.locked_until_ms > Date.now(),
    JSON.stringify(claimedItem).slice(0, 260));
  chk('领取的就是队首（最早的可领取样本，与 GET /annotations?status=pending 复算一致）',
    capped || (!!claimedItem && !!expected && claimedItem.id === expected.id),
    `expected=${expected?.id || '(none)'} claimed=${claimedItem?.id || '(none)'} pending=${pend.length}`);

  // ── 5. 全程无 console error ──────────────────────────────
  const cons = await withTimeout(b.call('browser_console_messages', { level: 'error', all: true }), 'console_messages');
  const errs = String(cons.text || '').split('\n').filter(l => /\[ERROR\]/.test(l) && !/favicon/.test(l));
  chk('全流程无 console error', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
} catch (e) {
  fatal = String(e?.message || e);
  chk('套件无异常中断（后续断言因此未执行）', false, fatal);
}

if (fatal) console.log('[fatal]', fatal);
const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close();
process.exit(bad.length ? 1 : 0);
