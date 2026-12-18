// Prompt Playground（A5 + C3/C4）：选一个 Prompt 版本 → 认出 {{变量}} 逐个填值 → 真跑模型。
// 顶部可切「单次 / 对比」：对比把同一份 prompt 与变量并发跑 1–3 个模型并排显示；
// 「保存配置」把模板 + 变量 + 模型行存成预设，下次一键回填。
// 输出区只显示这一次真实返回（耗时/Token/成本/warnings 都来自后端），不伪造样例。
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
import { Card, Empty, Field, NextSteps, PageWrap, Pill, SkeletonRows, TitleRow, ms, nf, toast, usd } from '../ui';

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
    setBody(v.body ?? '');
    setVars({});
    if (v.model) setModel(v.model);
  };

  const run = async () => {
    setBusy(true); setRunErr(''); setNeedModel(false); setNotReady(false); setRes(null); setErr503('');
    try {
      const r = await agentApi.playgroundRun({
        // prompt 传模板原文：后端负责替换 {{var}} 并对没填的变量给 warnings
        prompt: body, vars,
        ...(model.trim() ? { model: model.trim() } : {}),
        temperature: Number(temp) || 0,
        ...(Number(maxTokens) > 0 ? { max_tokens: Math.round(Number(maxTokens)) } : {}),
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
    setCmpBusy(true); setCmpErr(''); setCmpItems(null); setNeedModel(false); setNotReady(false); setErr503('');
    try {
      const items = await compareModels({ prompt: body, vars, runs: runsOf() });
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
    setBody(p.prompt ?? '');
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

  return (
    <PageWrap>
      <TitleRow title="Prompt Playground" actions={<>
        <div className="seg" role="group" aria-label="Playground 模式">
          <button data-testid="pg-mode-single" className={mode === 'single' ? 'on' : ''} aria-pressed={mode === 'single'}
            onClick={() => setMode('single')} title="一个模型跑一次">单次</button>
          <button data-testid="pg-mode-compare" className={mode === 'compare' ? 'on' : ''} aria-pressed={mode === 'compare'}
            onClick={() => setMode('compare')} title={`同一份 prompt 并发跑 1–${MAX_COMPARE_ROWS} 个模型，并排比较`}>对比</button>
        </div>
        <span className="dim" style={{ fontSize: 12 }}>真跑一次模型 · 不写入评估</span>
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
            onClick={() => nav('/trace/' + fromTrace + '?type=llm')}>回链路</button>
        </div>
      ) : null}
      <PresetBar draft={{ prompt: body, vars, runs: runsOf() }} onApply={applyPreset} />
      <div className="split" style={{ flex: 1, minHeight: 0, gap: 10, padding: '10px 12px 12px', alignItems: 'stretch' }}>
        <div style={{ flex: '1 1 48%', minWidth: 0, overflow: 'auto' }}>
          <Card title="Prompt" sub="选版本会把正文填进下面的编辑区；改这里的正文只影响这次试跑"
            right={<button className="btn btn-ghost" onClick={() => nav('/quality?tab=prompts')}>新建版本</button>}>
            {loading ? <SkeletonRows n={2} /> : (
              <>
                <Field label="Prompt 版本" hint={loadErr ? `版本列表不可用（${loadErr}），可手填正文` : '来自 /api/v1/prompts'}>
                  <select className="input" value={pick} onChange={e => pickVersion(e.target.value)}>
                    <option value="">{versions.length ? '（不选，手填正文）' : '（还没有保存的 Prompt 版本）'}</option>
                    {versions.map(v => <option key={v.key} value={v.key}>{v.name} {v.version}{v.model ? ` · ${v.model}` : ''}</option>)}
                  </select>
                </Field>
                {!versions.length && !loadErr && (
                  <div className="dim" style={{ fontSize: 12, marginBottom: 10 }}>还没有保存的 Prompt 版本，也可以直接在下面手写模板试跑。</div>
                )}
                <Field label="模板正文" hint="支持 {{变量}}">
                  <textarea className="input mono" style={{ minHeight: 170, padding: '8px 10px', lineHeight: 1.6 }}
                    value={body} placeholder={'你是客服助手，请基于以下上下文回答：\n上下文：{{context}}\n问题：{{question}}'}
                    onChange={e => setBody(e.target.value)} />
                </Field>
              </>
            )}
          </Card>

          <div style={{ height: 10 }} />
          <Card title="变量" sub={`从模板里识别出 ${names.length} 个`}>
            {names.length === 0 ? (
              <div className="dim" style={{ fontSize: 12 }}>模板里没有变量占位符：写 {'{{city}}'} 这样的占位符后，这里会出现对应输入框。</div>
            ) : (
              <div className="grid2">
                {names.map(n => (
                  <Field key={n} label={`{{${n}}}`} hint={missingVars.includes(n) ? '未填，后端会保留原文并提示' : undefined}>
                    <input className="input mono" value={vars[n] ?? ''} placeholder={n}
                      onChange={e => setVars(v => ({ ...v, [n]: e.target.value }))} />
                  </Field>
                ))}
              </div>
            )}
          </Card>

          <div style={{ height: 10 }} />
          {mode === 'single' ? (<>
            <Card title="模型参数" sub="留空 = 用平台默认配置">
              <div className="grid2">
                <Field label="模型"><input className="input mono" value={model} placeholder="gpt-4o-mini" onChange={e => setModel(e.target.value)} /></Field>
                <Field label="温度" hint="0–2"><input className="input" value={temp} onChange={e => setTemp(e.target.value)} /></Field>
                <Field label="最大 token"><input className="input" value={maxTokens} onChange={e => setMaxTokens(e.target.value)} /></Field>
              </div>
            </Card>

            <div className="row" style={{ gap: 8, marginTop: 10 }}>
              <button className="btn btn-primary" disabled={busy || !body.trim()} onClick={run}
                title={!body.trim() ? '先填模板正文（选一个 Prompt 版本或手写）' : '真的发一次模型请求'}>
                {busy ? '运行中…' : '运行'}
              </button>
              {missingVars.length > 0 && <span className="dim" style={{ fontSize: 11.5 }}>{missingVars.length} 个变量没填（后端会保留 {`{{${missingVars[0]}}}`} 原文并给 warning）</span>}
            </div>
          </>) : (<>
            <Card title="对比模型" sub={`1–${MAX_COMPARE_ROWS} 个模型 · 共享上面同一份 prompt 与变量`}
              right={<span className="dim" style={{ fontSize: 11.5 }}>并发调用 · 总超时 60s</span>}>
              <CompareRuns rows={rows} onChange={setRows} />
            </Card>

            <div className="row" style={{ gap: 8, marginTop: 10 }}>
              <button className="btn btn-primary" data-testid="pg-compare-run" disabled={cmpBusy || !body.trim()} onClick={runCompare}
                title={!body.trim() ? '先填模板正文（选一个 Prompt 版本或手写）' : '并发跑这几列：单个模型失败不影响其它列'}>
                {cmpBusy ? '对比中…' : '运行对比'}
              </button>
              {missingVars.length > 0 && <span className="dim" style={{ fontSize: 11.5 }}>{missingVars.length} 个变量没填（每个模型都会保留 {`{{${missingVars[0]}}}`} 原文并给 warning）</span>}
            </div>
          </>)}
        </div>

        <div style={{ flex: '1 1 52%', minWidth: 0, overflow: 'auto' }}>
          {mode === 'single' ? (
          <Card title="输出" sub={res ? `${res.model || model || '默认模型'} · ${pick ? pick.replace('@', ' ') : '手填模板'} · 真实返回` : '运行后显示这一次的真实返回'}
            right={res ? <button className="btn btn-ghost" onClick={() => { void copyText(res.output ?? '').then(ok => toast(ok ? '已复制输出' : '复制失败：请手动选中输出')); }}>复制</button> : undefined}>
            {needModel ? (
              <Empty main="还没有配置模型，无法试跑"
                why={`Playground 要真的调一次模型，需要先配置 OpenAI 兼容端点与密钥（后端返回：${err503 || '503 未配置模型'}）。`}
                action={<button className="btn btn-primary" onClick={() => nav('/settings/ai')}>去「AI 模型设置」配置</button>} />
            ) : notReady ? (
              <Empty main="Playground 接口还没就绪" why="后端 /api/v1/playground/run 返回 404/501；接口上线后这里就能直接跑。"
                action={<button className="btn" onClick={retry}>重试</button>} />
            ) : runErr ? (
              <Empty main="运行失败" why={runErr} action={<button className="btn" onClick={retry}>重试</button>} />
            ) : busy ? (
              <SkeletonRows n={4} />
            ) : !res ? (
              <div className="dim" style={{ fontSize: 12 }}>点左侧「运行」后，这里显示模型原文输出、耗时、Token、成本与 warnings。</div>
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
                        <Pill state="warn">warnings</Pill><span>{w}</span>
                      </div>
                    ))}
                  </div>
                )}
                <div className="codeblock">
                  <div className="codeblock-head"><span className="cb-name">output</span><span className="spacer" /><span className="dim">{String(res.output ?? '').length} 字符</span></div>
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
                why={`对比要真的并发调几次模型，需要先配置 OpenAI 兼容端点与密钥（后端返回：${err503 || '503 未配置模型'}）。`}
                action={<button className="btn btn-primary" onClick={() => nav('/settings/ai')}>去「AI 模型设置」配置</button>} />
            ) : notReady ? (
              <Empty main="对比接口还没就绪" why="后端 /api/v1/playground/compare 返回 404/501；接口上线后这里就能并排跑。"
                action={<button className="btn" onClick={retry}>重试</button>} />
            ) : cmpErr ? (
              <Empty main="对比运行失败" why={cmpErr} action={<button className="btn" onClick={retry}>重试</button>} />
            ) : cmpBusy ? (
              <SkeletonRows n={4} />
            ) : !cmpItems ? (
              <div className="dim" style={{ fontSize: 12 }}>点左侧「运行对比」后，这里并排显示每个模型的输出、耗时、Token、成本与 warnings。</div>
            ) : (
              <CompareResults items={cmpItems} />
            )}
          </Card>
          )}
        </div>
      </div>
      <div style={{ padding: '0 16px 12px' }}>
        <NextSteps items={[
          ['把这次结果和线上流量对比', () => nav('/llm/traces')],
          ['看这个 Prompt 的在线评分', () => nav('/quality?tab=evals')],
        ]} />
      </div>
    </PageWrap>
  );
}
