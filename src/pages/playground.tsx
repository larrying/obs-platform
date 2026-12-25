// Prompt Playground（A5 + C3/C4）：选一个 Prompt 版本 → 认出 {{变量}} 逐个填值 → 真跑模型。
// 顶部可切「单次 / 对比」：对比把同一份 prompt 与变量并发跑 1–3 个模型并排显示；
// 「保存配置」把模板 + 变量 + 模型行存成预设，下次一键回填。
// 输出区只显示这一次真实返回（耗时/Token/成本/警告信息都来自后端），不伪造样例。
// 没配模型时后端返 503：这里给中文引导（去哪里配），不把堆栈甩给用户。
// 入口除了侧栏，还有链路详情头部的「在 Playground 试跑」（C5）：走 URL 传 prompt/model/fromTrace，
// 所以刷新/分享都不丢；预填只做一次，用户改过之后不再覆盖。
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { agentApi, apiMissing, type APlaygroundResult, type APrompt, type APromptVersion } from '../data/agentApi';
import { CompareRuns, MAX_COMPARE_ROWS, blankCompareRow, type CompareRow } from '../components/playground/CompareRuns';
import { CompareResults } from '../components/playground/CompareResults';
import { PresetBar } from '../components/playground/PresetBar';
import { compareModels, type PlaygroundCompareItem, type PlaygroundPreset, type PlaygroundRunIn } from '../components/playground/api';
import { errText } from '../hooks';
import { copyText } from '../lib/clipboard';
import { Card, Empty, Field, Input, Modal, NextSteps, PageWrap, Pill, SkeletonRows, TitleRow, ms, nf, toast, usd } from '../ui';

const modelConfigHint = (reason: string) => reason.replace(/^模型未配置[:：]\s*/, '')
  || '请先在「AI 模型设置」填写服务地址、模型与 API Key，然后重试。';

const VAR_RE = /\{\{\s*([\w.\-]+)\s*\}\}/g;

/** 模板里的变量名（去重、按出现顺序）。变量替换由后端做，前端只负责把值填齐 */
function varsIn(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(VAR_RE)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

export default function Playground() {
  const nav = useNavigate();
  const [sp] = useSearchParams();
  // 从链路带过来的来源标记（C5）：只用来渲染顶部提示条与「回链路」链接，不参与运行。
  const fromTrace = sp.get('fromTrace') ?? '';
  const seedModel = sp.get('model') ?? '';
  const [prompts, setPrompts] = useState<APrompt[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState('');
  const [pick, setPick] = useState('');
  const [body, setBody] = useState('');
  const [vars, setVars] = useState<Record<string, string>>({});
  const [model, setModel] = useState('');
  const [temp, setTemp] = useState('0.2');
  const [maxTokens, setMaxTokens] = useState('512');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<APlaygroundResult | null>(null);
  const [runErr, setRunErr] = useState('');
  // 两种“跑不了”要分开说：503 = 没配模型（给引导），404/501 = 接口还没上（给重试）
  const [needModel, setNeedModel] = useState(false);
  const [notReady, setNotReady] = useState(false);
  // 503 时后端给的原因（例如「AI 未配置」）要原样带上：引导要具体，不能只说“失败”
  const [err503, setErr503] = useState('');
  // 模式：单次 = 原来的单模型试跑；对比 = 同一份 prompt 并发跑 1–3 个模型（C3）
  const [mode, setMode] = useState<'single' | 'compare'>('single');
  const [rows, setRows] = useState<CompareRow[]>(() => [blankCompareRow()]);
  const [cmpItems, setCmpItems] = useState<PlaygroundCompareItem[] | null>(null);
  const [cmpErr, setCmpErr] = useState('');
  const [cmpBusy, setCmpBusy] = useState(false);
  // P2：多轮消息编辑 / 结构化输出 JSON Schema / 工具配置 / 保存为 Prompt 版本
  const [inputMode, setInputMode] = useState<'template' | 'messages'>('template');
  const [msgs, setMsgs] = useState<{ role: 'system' | 'user' | 'assistant'; content: string }[]>([{ role: 'user', content: '' }]);
  const [schemaJson, setSchemaJson] = useState('');
  const [toolsJson, setToolsJson] = useState('');
  const [saveDlg, setSaveDlg] = useState<{ name: string; version: string; body: string } | null>(null);
  const [saveErr, setSaveErr] = useState('');
  const [saveBusy, setSaveBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true); setLoadErr('');
    agentApi.prompts()
      .then(r => { if (alive) setPrompts(r.prompts ?? []); })
      .catch(e => { if (alive) setLoadErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, []);

  // C5 预填：URL 带 prompt 就填模板正文（不是变量——链路那边拿到的是完整输入文本），
  // 带 model 就填默认模型。只做一次：用户改过之后，重渲染/URL 变化都不允许把它换掉。
  const prefilled = useRef(false);
  useEffect(() => {
    if (prefilled.current) return;
    prefilled.current = true;
    const prompt = sp.get('prompt') ?? '';
    if (prompt) setBody(prompt);
    const model0 = sp.get('model') ?? '';
    if (model0) setModel(model0);
  }, [sp]);

  const versions: (APromptVersion & { key: string })[] = prompts.flatMap(p =>
    (p.versions ?? []).map(v => ({ ...v, key: `${v.name}@${v.version}` })));
  const names = varsIn(body);
  const missingVars = names.filter(n => !(vars[n] ?? '').trim());

  // 多轮 / 工具 / Schema 组装成后端 payload；校验错误在调用模型前就给出，不浪费一次请求。
  const buildExtras = (): { payload: Record<string, unknown>; error?: string } => {
    const payload: Record<string, unknown> = {};
    if (inputMode === 'messages') {
      const list = msgs.map(m => ({ role: m.role, content: m.content.trim() })).filter(m => m.content);
      if (!list.length) return { payload, error: '至少填写一条非空消息（system / user / assistant）' };
      payload.messages = list;
    }
    if (schemaJson.trim()) {
      try {
        const parsed = JSON.parse(schemaJson) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { payload, error: '输出 JSON Schema 必须是 JSON 对象' };
        payload.response_schema = parsed;
      } catch { return { payload, error: '输出 JSON Schema 不是合法 JSON，请检查括号、引号和逗号' }; }
    }
    if (toolsJson.trim()) {
      try {
        const parsed = JSON.parse(toolsJson) as unknown;
        if (!Array.isArray(parsed)) return { payload, error: '工具配置必须是 OpenAI tools 的 JSON 数组' };
        payload.tools = parsed;
      } catch { return { payload, error: '工具配置不是合法 JSON，请检查括号、引号和逗号' }; }
    }
    return { payload };
  };

  // 当前配置归一成后端认识的模型行（保存预设、跑对比都用它）。
  // 对比模式只收写了模型名的行；一行都没写就发一行空模型，让后端用平台默认模型。
  const runsOf = (): PlaygroundRunIn[] => {
    const filled = mode === 'compare' ? rows.filter(r => r.model.trim() !== '') : [];
    const list: CompareRow[] = mode === 'compare'
      ? (filled.length ? filled : [rows[0]])
      : [{ model, temperature: temp, maxTokens }];
    return list.map(r => ({
      ...(r.model.trim() ? { model: r.model.trim() } : {}),
      ...(r.temperature.trim() !== '' && Number.isFinite(Number(r.temperature)) ? { temperature: Number(r.temperature) } : {}),
      ...(Number(r.maxTokens) > 0 ? { max_tokens: Math.round(Number(r.maxTokens)) } : {}),
    }));
  };

  const pickVersion = (key: string) => {
    setPick(key);
    const v = versions.find(x => x.key === key);
    if (!v) return;
    setInputMode('template');
    setBody(v.body ?? '');
    setVars({});
    if (v.model) setModel(v.model);
  };

  const run = async () => {
    const ex = buildExtras();
    if (ex.error) { setRunErr(ex.error); setRes(null); return; }
    if (inputMode === 'template' && !body.trim()) { setRunErr('prompt 不能为空'); return; }
    setBusy(true); setRunErr(''); setNeedModel(false); setNotReady(false); setRes(null); setErr503('');
    try {
      const r = await agentApi.playgroundRun({
        // prompt 传模板原文：后端负责替换 {{var}} 并对没填的变量给 warnings；多轮模式传 messages
        prompt: inputMode === 'template' ? body : '',
        vars: inputMode === 'template' ? vars : {},
        ...(model.trim() ? { model: model.trim() } : {}),
        temperature: Number(temp) || 0,
        ...(Number(maxTokens) > 0 ? { max_tokens: Math.round(Number(maxTokens)) } : {}),
        ...(ex.payload as { messages?: { role: 'system' | 'user' | 'assistant'; content: string }[]; tools?: unknown[]; response_schema?: Record<string, unknown> }),
      });
      setRes(r);
    } catch (e) {
      const msg = String((e as Error).message ?? e);
      if (/^503\b/.test(msg)) {
        setNeedModel(true);
        setErr503(msg.replace(/^\d{3}\s*/, '').slice(0, 200));
      } else if (apiMissing(e)) setNotReady(true);
      else setRunErr(errText(e));
    } finally { setBusy(false); }
  };

  // 对比：同一份 prompt / 变量并发跑几列，单列失败只影响它自己（后端 ok=false + 中文原因）
  const runCompare = async () => {
    const ex = buildExtras();
    if (ex.error) { setCmpErr(ex.error); setCmpItems(null); return; }
    if (inputMode === 'template' && !body.trim()) { setCmpErr('prompt 不能为空'); return; }
    setCmpBusy(true); setCmpErr(''); setCmpItems(null); setNeedModel(false); setNotReady(false); setErr503('');
    try {
      const items = await compareModels({
        prompt: inputMode === 'template' ? body : '',
        vars: inputMode === 'template' ? vars : {},
        runs: runsOf(),
        ...(ex.payload as { messages?: { role: 'system' | 'user' | 'assistant'; content: string }[]; tools?: unknown[]; response_schema?: Record<string, unknown> }),
      });
      setCmpItems(items);
    } catch (e) {
      const msg = String((e as Error).message ?? e);
      if (/^503\b/.test(msg)) {
        setNeedModel(true);
        setErr503(msg.replace(/^\d{3}\s*/, '').slice(0, 200));
      } else if (apiMissing(e)) setNotReady(true);
      else setCmpErr(errText(e));
    } finally { setCmpBusy(false); }
  };

  // 载入预设：模板 / 变量照填；模型行多于一行就进对比模式，只有一行就回填单次参数
  const applyPreset = (p: PlaygroundPreset) => {
    setBody(p.prompt ?? ''); setInputMode('template');
    setVars(p.vars ?? {});
    setRes(null); setCmpItems(null); setRunErr(''); setCmpErr(''); setErr503('');
    setNeedModel(false); setNotReady(false);
    const saved = (p.runs ?? []).slice(0, MAX_COMPARE_ROWS).map(r => ({
      model: r.model ?? '',
      temperature: r.temperature != null ? String(r.temperature) : '0.2',
      maxTokens: r.max_tokens != null && r.max_tokens > 0 ? String(r.max_tokens) : '512',
    }));
    if (saved.length > 1) { setMode('compare'); setRows(saved); return; }
    if (saved.length === 1) {
      setMode('single');
      setModel(saved[0].model); setTemp(saved[0].temperature); setMaxTokens(saved[0].maxTokens);
    }
  };

  const retry = () => (mode === 'compare' ? runCompare() : run());
  const canRun = inputMode === 'template' ? !!body.trim() : msgs.some(m => m.content.trim().length > 0);
  const openSavePrompt = () => {
    const name0 = pick ? pick.split('@')[0] : '';
    const body0 = inputMode === 'template' ? body : msgs.filter(m => m.content.trim()).map(m => `[${m.role}]\n${m.content.trim()}`).join('\n\n');
    setSaveErr(''); setSaveDlg({ name: name0, version: 'v1', body: body0 });
  };

  return (
    <PageWrap>
      <TitleRow title="Prompt Playground" actions={<>
        <div className="seg" role="group" aria-label="Playground 模式">
          <button data-testid="pg-mode-single" className={mode === 'single' ? 'on' : ''} aria-pressed={mode === 'single'}
            onClick={() => setMode('single')} title="一个模型跑一次">单次</button>
          <button data-testid="pg-mode-compare" className={mode === 'compare' ? 'on' : ''} aria-pressed={mode === 'compare'}
            onClick={() => setMode('compare')} title={`同一份 prompt 并发跑 1–${MAX_COMPARE_ROWS} 个模型，并排比较`}>对比</button>
        </div>
        <button className="btn" onClick={() => nav('/quality?tab=prompts')}>Prompt 版本</button>
      </>} />
      {fromTrace ? (
        <div data-testid="pg-from-trace"
          className="flex items-center gap-2 border-b border-line bg-surface-2 px-4 py-1.5 text-note text-t2">
          <span>
            来自链路 <span className="font-mono">{fromTrace}</span>：已把这条链路 LLM span 的输入填进模板
            {seedModel ? `（模型 ${seedModel}）` : ''}。只预填这一次，改过就按你改的跑。
          </span>
          <button type="button" className="sg-link ml-auto shrink-0 text-primary hover:underline"
            onClick={() => nav('/llm/traces/' + encodeURIComponent(fromTrace))}>回链路</button>
        </div>
      ) : null}
      <PresetBar draft={{ prompt: body, vars, runs: runsOf() }} onApply={applyPreset} />
      <div className="split" style={{ flex: 1, minHeight: 0, gap: 10, padding: '10px 12px 12px', alignItems: 'stretch' }}>
        <div style={{ flex: '1 1 48%', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
          <Card title="Prompt" sub={inputMode === 'template' ? '选择已保存版本会填进正文，也可以直接手写试跑' : '按 system / user / assistant 逐条编辑多轮消息'}
            right={<div className="seg" role="group" aria-label="输入方式" style={{ flexShrink: 0 }}>
              <button data-testid="pg-input-template" className={inputMode === 'template' ? 'on' : ''} aria-pressed={inputMode === 'template'}
                onClick={() => setInputMode('template')}>模板</button>
              <button data-testid="pg-input-messages" className={inputMode === 'messages' ? 'on' : ''} aria-pressed={inputMode === 'messages'}
                onClick={() => setInputMode('messages')}>多轮消息</button>
            </div>}>
            {loading ? <SkeletonRows n={2} /> : (
              <>
                <Field label="Prompt 版本" hint={loadErr ? `版本列表不可用（${loadErr}），可手填正文` : undefined}>
                  <select className="input" value={pick} onChange={e => pickVersion(e.target.value)}>
                    <option value="">{versions.length ? '（不选，手填正文）' : '（还没有保存的 Prompt 版本）'}</option>
                    {versions.map(v => <option key={v.key} value={v.key}>{v.name} {v.version}{v.model ? ` · ${v.model}` : ''}</option>)}
                  </select>
                </Field>
                {inputMode === 'template' ? (
                  <Field label="模板正文" hint="支持 {{变量}}，变量会自动出现输入框">
                    <textarea className="input mono" style={{ minHeight: 170, padding: '8px 10px', lineHeight: 1.6 }}
                      value={body} placeholder="输入模板正文（支持 {{变量}}）…"
                      onChange={e => setBody(e.target.value)} />
                  </Field>
                ) : (
                  <div data-testid="pg-messages">
                    <div className="row" style={{ justifyContent: 'space-between', marginBottom: 4 }}>
                      <span className="field-label">消息列表（{msgs.length}/12）</span>
                      <button className="btn btn-ghost" style={{ height: 24, fontSize: 11.5 }} disabled={msgs.length >= 12}
                        data-testid="pg-msg-add" onClick={() => setMsgs(m => [...m, { role: m.length === 0 ? 'user' : (m[m.length - 1].role === 'user' ? 'assistant' : 'user'), content: '' }])}>+ 添加消息</button>
                    </div>
                    <div className="stack" style={{ gap: 6 }}>
                      {msgs.map((m, i) => (
                        <div key={i} data-testid={`pg-msg-${i}`} style={{ border: '1px solid var(--line)', borderRadius: 6, padding: 6, background: 'var(--surface-2)' }}>
                          <div className="row" style={{ gap: 6, marginBottom: 4 }}>
                            <select className="btn" style={{ height: 26, fontSize: 12 }} value={m.role} aria-label={`第 ${i + 1} 条消息角色`}
                              onChange={e => setMsgs(list => list.map((x, j) => (j === i ? { ...x, role: e.target.value as typeof x.role } : x)))}>
                              <option value="system">system</option><option value="user">user</option><option value="assistant">assistant</option>
                            </select>
                            <span className="dim" style={{ fontSize: 11 }}>第 {i + 1} 条</span>
                            <span className="spacer" />
                            <button className="btn btn-ghost" style={{ height: 24, fontSize: 11 }} disabled={msgs.length <= 1}
                              onClick={() => setMsgs(list => list.filter((_, j) => j !== i))}>删除</button>
                          </div>
                          <textarea className="input mono" rows={2} style={{ width: '100%', fontSize: 12, lineHeight: 1.5 }}
                            aria-label={`第 ${i + 1} 条消息内容`} value={m.content} placeholder={`${m.role} 消息内容…`}
                            onChange={e => setMsgs(list => list.map((x, j) => (j === i ? { ...x, content: e.target.value } : x)))} />
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </Card>

          {inputMode === 'template' && names.length > 0 && (
            <>
              <div style={{ height: 10 }} />
              <Card title="变量" sub={`从模板里识别出 ${names.length} 个`}>
                <div className="grid2">
                  {names.map(n => (
                    <Field key={n} label={`{{${n}}}`} hint={missingVars.includes(n) ? '未填，生成结果时会保留占位符并提示' : undefined}>
                      <input className="input mono" value={vars[n] ?? ''} placeholder={n}
                        onChange={e => setVars(v => ({ ...v, [n]: e.target.value }))} />
                    </Field>
                  ))}
                </div>
              </Card>
            </>
          )}

          <div style={{ height: 10 }} />
          {mode === 'single' ? (<>
            <Card title="模型参数" sub="留空 = 用平台默认配置">
              <div className="grid2">
                <Field label="模型"><input className="input mono" value={model} placeholder="留空使用平台默认" onChange={e => setModel(e.target.value)} /></Field>
                <Field label="温度" hint="0–2"><input className="input" value={temp} onChange={e => setTemp(e.target.value)} /></Field>
                <Field label="最大 token"><input className="input" value={maxTokens} onChange={e => setMaxTokens(e.target.value)} /></Field>
              </div>
            </Card>

          </>) : (<>
            <Card title="对比模型" sub={`1–${MAX_COMPARE_ROWS} 个模型 · 共享上面同一份 prompt / 消息与变量`}
              right={<span className="dim" style={{ fontSize: 11.5 }}>并发调用 · 总超时 60s</span>}>
              <CompareRuns rows={rows} onChange={setRows} />
            </Card>

          </>)}
          <div style={{ height: 10 }} />
          <details data-testid="pg-advanced" style={{ border: '1px solid var(--line)', borderRadius: 'var(--r)', background: 'var(--surface)', padding: '6px 10px' }}>
            <summary style={{ cursor: 'pointer', fontSize: 12.5, fontWeight: 600 }}>高级：结构化输出 Schema / 工具（可选）</summary>
            <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <Field label="输出 JSON Schema" hint="填了会作为 json_response 工具传给模型，要求返回符合 Schema 的 JSON">
                <textarea className="input mono" data-testid="pg-schema" rows={3} style={{ width: '100%', fontSize: 11.5, lineHeight: 1.5 }}
                  value={schemaJson} placeholder={'{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}'}
                  onChange={e => setSchemaJson(e.target.value)} />
              </Field>
              <Field label="工具配置（OpenAI tools JSON 数组）" hint="可选；OpenAI tools JSON 数组，最多 4 个 function 工具">
                <textarea className="input mono" data-testid="pg-tools" rows={3} style={{ width: '100%', fontSize: 11.5, lineHeight: 1.5 }}
                  value={toolsJson} placeholder="[]" onChange={e => setToolsJson(e.target.value)} />
              </Field>
            </div>
          </details>
          </div>
          <div className="row pg-run-bar" data-testid="pg-run-bar" style={{ alignItems: 'center', gap: 8, borderTop: '1px solid var(--line)', marginTop: 8, paddingTop: 8 }}>
            {mode === 'single' ? (
              <>
                <button className="btn btn-primary" disabled={busy || !canRun} onClick={run}
                  title={!canRun ? (inputMode === 'template' ? '先填模板正文（选一个 Prompt 版本或手写）' : '至少填写一条非空消息') : '真的发一次模型请求'}>
                  {busy ? '运行中…' : '运行'}
                </button>
                {missingVars.length > 0 && <span className="dim" style={{ fontSize: 11.5 }}>{missingVars.length} 个变量未填，将保留原文</span>}
                <button className="btn btn-ghost" data-testid="pg-save-prompt" title="把当前模板/消息存为一个新的 Prompt 版本" onClick={openSavePrompt}>存为 Prompt 版本</button>
              </>
            ) : (
              <>
                <button className="btn btn-primary" data-testid="pg-compare-run" disabled={cmpBusy || !canRun} onClick={runCompare}
                  title={!canRun ? (inputMode === 'template' ? '先填模板正文（选一个 Prompt 版本或手写）' : '至少填写一条非空消息') : '并发跑这几列：单个模型失败不影响其它列'}>
                  {cmpBusy ? '对比中…' : '运行对比'}
                </button>
                {missingVars.length > 0 && <span className="dim" style={{ fontSize: 11.5 }}>{missingVars.length} 个变量未填，将保留原文</span>}
              </>
            )}
          </div>
        </div>

        <div style={{ flex: '1 1 52%', minWidth: 0, overflow: 'auto' }}>
          {mode === 'single' ? (
          <Card title="输出" sub={res ? `${res.model || model || '默认模型'} · ${pick ? pick.replace('@', ' ') : '手填模板'} · 真实返回` : '运行后显示这一次的真实返回'}
            right={res ? <button className="btn btn-ghost" onClick={() => { void copyText(res.output ?? '').then(ok => toast(ok ? '已复制输出' : '复制失败：请手动选中输出')); }}>复制</button> : undefined}>
            {needModel ? (
              <Empty main="还没有配置模型，无法试跑"
                why={modelConfigHint(err503)}
                action={<button className="btn btn-primary" onClick={() => nav('/settings/ai')}>去「AI 模型设置」配置</button>} />
            ) : notReady ? (
              <Empty main="Playground 暂不可用" why="服务端未启用该能力，请先配置模型或稍后重试。"
                action={<button className="btn" onClick={retry}>重试</button>} />
            ) : runErr ? (
              <Empty main="运行失败" why={runErr} action={<button className="btn" onClick={retry}>重试</button>} />
            ) : busy ? (
              <SkeletonRows n={4} />
            ) : !res ? (
              <div className="dim" style={{ fontSize: 12 }}>点左侧「运行」后，这里显示模型原文输出、耗时、Token、成本与警告信息。</div>
            ) : (
              <>
                <div className="row" style={{ gap: 12, marginBottom: 8, flexWrap: 'wrap' }}>
                  <span className="dim" style={{ fontSize: 11.5 }}>耗时 <b className="tnum">{ms(Number(res.latency_ms ?? 0))}</b></span>
                  <span className="dim" style={{ fontSize: 11.5 }}>Token <b className="tnum">{nf(Number(res.usage?.input_tokens ?? 0))} 入 / {nf(Number(res.usage?.output_tokens ?? 0))} 出</b></span>
                  <span className="dim" style={{ fontSize: 11.5 }}>成本 <b className="tnum">{usd(Number(res.cost_usd ?? 0))}</b></span>
                </div>
                {(res.warnings ?? []).length > 0 && (
                  <div style={{ marginBottom: 8 }}>
                    {(res.warnings ?? []).map((w, i) => (
                      <div key={i} className="row" style={{ gap: 6, fontSize: 12, marginBottom: 4 }}>
                        <Pill state="warn">警告</Pill><span>{w}</span>
                      </div>
                    ))}
                  </div>
                )}
                <div className="codeblock">
                  <div className="codeblock-head"><span className="cb-name">输出</span><span className="spacer" /><span className="dim">{String(res.output ?? '').length} 字符</span></div>
                  <pre className="mono">{res.output || '(空返回)'}</pre>
                </div>
              </>
            )}
          </Card>
          ) : (
          <Card title="对比结果"
            sub={cmpItems ? `${cmpItems.length} 个模型 · ${pick ? pick.replace('@', ' ') : '手填模板'} · 真实返回` : '运行对比后并排显示每个模型的真实返回（单列失败不影响其它列）'}
            right={cmpItems ? <button className="btn btn-ghost" data-testid="pg-compare-copy-all"
              onClick={() => {
                const text = cmpItems.map(it => `## ${it.model || '默认模型'}\n${it.ok ? (it.output ?? '') : (it.error ?? '')}`).join('\n\n');
                void copyText(text).then(ok => toast(ok ? '已复制全部输出' : '复制失败：请手动选中输出'));
              }}>复制全部</button> : undefined}>
            {needModel ? (
              <Empty main="还没有配置模型，无法对比"
                why={modelConfigHint(err503)}
                action={<button className="btn btn-primary" onClick={() => nav('/settings/ai')}>去「AI 模型设置」配置</button>} />
            ) : notReady ? (
              <Empty main="对比暂不可用" why="服务端未启用该能力，请先配置模型或稍后重试。"
                action={<button className="btn" onClick={retry}>重试</button>} />
            ) : cmpErr ? (
              <Empty main="对比运行失败" why={cmpErr} action={<button className="btn" onClick={retry}>重试</button>} />
            ) : cmpBusy ? (
              <SkeletonRows n={4} />
            ) : !cmpItems ? (
              <div className="dim" style={{ fontSize: 12 }}>点左侧「运行对比」后，这里并排显示每个模型的输出、耗时、Token、成本与警告信息。</div>
            ) : (
              <CompareResults items={cmpItems} />
            )}
          </Card>
          )}
        </div>
      </div>
      {saveDlg && (
        <Modal title="存为 Prompt 版本" onClose={() => setSaveDlg(null)} wide
          footer={<>
            <button className="btn" onClick={() => setSaveDlg(null)}>取消</button>
            <button className="btn btn-primary" data-testid="pg-save-prompt-submit" disabled={saveBusy}
              onClick={async () => {
                if (!saveDlg.name.trim() || !saveDlg.version.trim()) { setSaveErr('名称与版本必填'); return; }
                if (!saveDlg.body.trim()) { setSaveErr('模板正文不能为空'); return; }
                setSaveBusy(true); setSaveErr('');
                try {
                  await agentApi.createPromptVersion({ name: saveDlg.name.trim(), version: saveDlg.version.trim(), body: saveDlg.body });
                  toast(`已保存 ${saveDlg.name.trim()} ${saveDlg.version.trim()}`);
                  setPrompts((await agentApi.prompts()).prompts ?? []);
                  setSaveDlg(null);
                } catch (e) { setSaveErr(String((e as Error).message ?? e)); } finally { setSaveBusy(false); }
              }}>{saveBusy ? '保存中…' : '保存版本'}</button>
          </>}>
          <div className="grid2">
            <Field label="名称"><Input value={saveDlg.name} onChange={v => setSaveDlg({ ...saveDlg, name: v })} placeholder="如 refund-bot" /></Field>
            <Field label="版本"><Input value={saveDlg.version} onChange={v => setSaveDlg({ ...saveDlg, version: v })} placeholder="v1" /></Field>
          </div>
          <div className="dim" style={{ fontSize: 11.5, marginBottom: 4 }}>保存后可在 Prompt 版本页按发布标签上线；同名再加版本即新版本</div>
          <textarea className="input mono" rows={8} style={{ width: '100%', lineHeight: 1.55 }} value={saveDlg.body}
            aria-label="Prompt 模板正文" placeholder="Prompt 模板正文…"
            onChange={e => setSaveDlg({ ...saveDlg, body: e.target.value })} />
          {saveErr && <div className="field-error" role="alert" data-testid="pg-save-prompt-err">{saveErr}</div>}
        </Modal>
      )}
      <div style={{ padding: '0 16px 12px' }}>
        <NextSteps items={[
          ['把这次结果和线上流量对比', () => nav('/llm/traces')],
          ['看这个 Prompt 的在线评分', () => nav('/quality?tab=evals')],
        ]} />
      </div>
    </PageWrap>
  );
}
