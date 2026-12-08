// AI 可观测 › 属性映射（对齐 SigNoz LLMObservability › Attribute Mapping + Test）
//
// 断言口径：
//   · 配置只在「保存」后落库（未保存时按钮旁写明），保存后 GET 接口必须逐字一致；
//   · 校验在后端：组内重复目标字段 / 超上限 → 400 + 中文提示，前端不得静默吞掉；
//   · Test tab 用一条 span 的属性当场试映射，命中给出「哪个属性 → 哪个字段」，未命中要明说；
//   · 映射只影响展示与统计口径，不动原始属性（页面必须有这句说明）。
import { start } from '../pwlib.mjs';

const B = 'http://127.0.0.1:18700';
const b = await start();
const out = [];
const chk = (n, ok, d = '') => { out.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
// 同一个 hash 再 goto 不会重挂 SPA（Playwright 视作同 URL 无导航）；
// 换一个 ?t= 让 index.html 重新加载，等价于用户 F5
const reload = async (ms = 1800) => { await b.nav(`${B}/?t=${Date.now()}#/attr-mapping`); await sleep(ms); };
const getJson = async p => (await fetch(B + '/api/v1' + p)).json();
const postJson = async (p, body) => {
  const r = await fetch(B + '/api/v1' + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const tid = sel => b.ev(`document.querySelector('[data-testid="${sel}"]')?.innerText.replace(/\\s+/g,' ')||''`);
// pwlib 只暴露 nav/ev/shot；点、填、选、console 走 MCP 工具
const click = t => b.call('browser_click', { element: t, target: t });
const select = (t, v) => b.call('browser_select_option', { element: t, target: t, values: [v] });
const fill = (t, v) => b.ev(`(()=>{const el=document.querySelector(${JSON.stringify(t)});if(!el)return 'no-el';
  const d=Object.getOwnPropertyDescriptor(el.constructor.prototype,'value');d.set.call(el,${JSON.stringify(v)});
  el.dispatchEvent(new Event('input',{bubbles:true}));return 'ok';})()`);
const errors = async () => {
  const r = await b.call('browser_console_messages', { level: 'error', all: true });
  const txt = r.text || '';
  if (/No console|no messages/i.test(txt)) return [];
  if (/Total messages: \d+ \(Errors: 0/.test(txt)) return [];
  return txt.split('\n').filter(Boolean);
};

// 每轮从干净配置开始（否则上一次跑剩的组会让计数断言飘）
await postJson('/attr-mapping', { groups: [] });

await b.nav(B + '/#/attr-mapping');
await sleep(1800);

// 1 · 基本骨架
const shell = await b.ev(`(()=>({
  page: !!document.querySelector('[data-testid="am-page"]'),
  tabs: [...document.querySelectorAll('button.tab')].map(x=>x.innerText.trim()),
  note: /不篡改|不改|原始属性/.test(document.querySelector('[data-testid="am-page"]')?.innerText||''),
}))()`);
chk('页面骨架：am-page + 两个 tab', shell.page && shell.tabs.includes('映射配置') && shell.tabs.includes('测试'), JSON.stringify(shell));
chk('页面写明「不篡改原始属性」', shell.note === true, String(shell.note));

// 2 · 空态
chk('空配置显示「还没有映射组」', (await tid('am-groups')).includes('还没有映射组'), await tid('am-groups'));

// 3 · 新建组 → 默认 1 条空规则
await click('[data-testid="am-group-new"]');
await sleep(500);
const created = await b.ev(`(()=>({
  groups: document.querySelectorAll('[data-testid="am-group-item"]').length,
  rules: document.querySelectorAll('[data-testid="am-rule-row"]').length,
  dirty: /未保存/.test(document.body.innerText),
}))()`);
chk('新建组：左侧 1 组 + 组内默认 1 条空规则', created.groups === 1 && created.rules === 1, JSON.stringify(created));
chk('新建后标记未保存', created.dirty === true, String(created.dirty));

// 4 · 填规则并保存
await fill('[data-testid="am-rule-row"] [data-testid="am-rule-source"]', 'llm.model');
await select('[data-testid="am-rule-target"]', 'model');
await click('[data-testid="am-save"]');
await sleep(1200);
const saved = await getJson('/attr-mapping');
chk('保存后接口里出现该规则（source/target 逐字一致）',
  saved.groups?.length === 1 && saved.groups[0].rules?.[0]?.source === 'llm.model' && saved.groups[0].rules[0].target === 'model',
  JSON.stringify(saved).slice(0, 200));
chk('保存后组 id 已换成稳定 id（不再是 local-*）',
  !!saved.groups?.[0]?.id && !/^local-/.test(saved.groups[0].id), JSON.stringify(saved.groups?.[0]?.id));
chk('保存后不再显示「有未保存的修改」', !/未保存/.test(await b.ev('document.body.innerText')), '');

// 5 · 重复目标字段 → 后端 400 + 中文提示（同组内一个目标只能吃一条规则）
const dup = await postJson('/attr-mapping', {
  groups: [{ id: 'g1', name: '重复目标', enabled: true, rules: [{ source: 'a', target: 'model' }, { source: 'b', target: 'model' }] }],
});
chk('组内重复目标字段 → 400 + 中文提示',
  dup.status === 400 && /重复|已存在|只能映射一次/.test(JSON.stringify(dup.body)), `${dup.status} ${JSON.stringify(dup.body)}`);

// 6 · 白名单外的目标 → 400
const badTarget = await postJson('/attr-mapping', {
  groups: [{ id: 'g2', name: 'x', enabled: true, rules: [{ source: 'a', target: 'not_a_field' }] }],
});
chk('白名单外目标字段 → 400', badTarget.status === 400, `${badTarget.status}`);

// 7 · 上限：33 条规则 / 9 组 → 400
const many = (n) => Array.from({ length: n }, (_, i) => ({ source: `s${i}`, target: i === 0 ? 'model' : 'provider' }));
const tooManyRules = await postJson('/attr-mapping', {
  groups: [{ id: 'g3', name: 'x', enabled: true, rules: [...many(32), { source: 'overflow', target: 'user_id' }] }],
});
chk('单组 > 32 条规则 → 400', tooManyRules.status === 400, `${tooManyRules.status}`);
const tooManyGroups = await postJson('/attr-mapping', {
  groups: Array.from({ length: 9 }, (_, i) => ({ id: `g${i}`, name: `组${i}`, enabled: true, rules: [] })),
});
chk('> 8 个映射组 → 400', tooManyGroups.status === 400, `${tooManyGroups.status}`);

// 8 · 恢复一份两组的配置：验证「先命中的组占住目标字段」
await postJson('/attr-mapping', {
  groups: [
    { id: 'ga', name: '团队 A', enabled: true, rules: [{ source: 'llm.model', target: 'model' }] },
    { id: 'gb', name: '兜底', enabled: true, rules: [
      { source: 'gen_ai.request.model', target: 'model' },
      { source: 'gen_ai.usage.prompt_tokens', target: 'prompt_tokens' },
    ] },
  ],
});
await reload();

// 9 · Test tab：命中 1 条（model），另一条链路被前一组占住 → 出现 2 条命中？不：目标已被占，第二条规则不该命中
await click('button.tab:has-text("测试")');
await sleep(600);
await fill('[data-testid="am-test-input"]', '{"llm.model":"gpt-4o","gen_ai.request.model":"claude-3-5-sonnet","gen_ai.usage.prompt_tokens":"120","unrelated":"x"}');
await click('[data-testid="am-test-run"]');
await sleep(1200);
const test = await b.ev(`(()=>({
  text: document.querySelector('[data-testid="am-test-result"]')?.innerText.replace(/\\s+/g,' ')||'',
  hits: document.querySelectorAll('[data-testid="am-test-hit"]').length,
}))()`);
chk('Test：两个来源映射同一目标时，只有第一优先级命中（hits=2：model + prompt_tokens）', test.hits === 2, JSON.stringify(test).slice(0, 200));
chk('Test：模型取「团队 A」的 llm.model，不是 claude', /gpt-4o/.test(test.text) && !/claude-3-5-sonnet/.test(test.text), test.text.slice(0, 200));
chk('Test：token 字段被兜底组填上', /120/.test(test.text), test.text.slice(0, 200));
chk('Test：未使用的属性明确标「未命中」', /unrelated[^|]{0,12}未命中|未命中[^|]{0,20}unrelated/.test(test.text), test.text.slice(-160));

// 10 · 非法 JSON → 中文报错，不静默失败
await fill('[data-testid="am-test-input"]', '{bad json');
await click('[data-testid="am-test-run"]');
await sleep(800);
const badJson = await tid('am-error');
chk('非法 JSON → 就地中文报错', /JSON|格式|合法/.test(badJson), badJson);

// 11 · 刷新后配置仍在（持久化，不是内存态）
await reload();
const afterReload = await b.ev(`document.querySelectorAll('[data-testid="am-group-item"]').length`);
chk('刷新后仍有 2 个映射组（落库）', afterReload === 2, afterReload);

// 12 · 全程无 console error
const errs = await errors();
chk('全程无 console error', errs.length === 0, JSON.stringify(errs).slice(0, 200));

const bad = out.filter(([, ok]) => !ok);
console.log(`\n${out.length - bad.length}/${out.length} passed`);
await b.close();
process.exit(bad.length ? 1 : 0);
