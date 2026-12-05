// Prompt Playground（A5）：选一个 Prompt 版本 → 认出 {{变量}} 逐个填值 → 真跑一次模型。
// 输出区只显示这一次真实返回（耗时/Token/成本/warnings 都来自后端），不伪造样例。
// 没配模型时后端返 503：这里给中文引导（去哪里配），不把堆栈甩给用户。
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, apiMissing, type APlaygroundResult, type APrompt, type APromptVersion } from '../data/agentApi';
import { errText } from '../hooks';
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

  useEffect(() => {
    let alive = true;
    setLoading(true); setLoadErr('');
    agentApi.prompts()
      .then(r => { if (alive) setPrompts(r.prompts ?? []); })
      .catch(e => { if (alive) setLoadErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, []);

  const versions: (APromptVersion & { key: string })[] = prompts.flatMap(p =>
    (p.versions ?? []).map(v => ({ ...v, key: `${v.name}@${v.version}` })));
  const names = varsIn(body);
  const missingVars = names.filter(n => !(vars[n] ?? '').trim());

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

  return (
    <PageWrap>
      <TitleRow title="Prompt Playground" actions={<>
        <span className="dim" style={{ fontSize: 12 }}>真跑一次模型 · 不写入评估</span>
        <button className="btn" onClick={() => nav('/quality?tab=prompts')}>Prompt 管理</button>
      </>} />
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
        </div>

        <div style={{ flex: '1 1 52%', minWidth: 0, overflow: 'auto' }}>
          <Card title="输出" sub={res ? `${res.model || model || '默认模型'} · ${pick ? pick.replace('@', ' ') : '手填模板'} · 真实返回` : '运行后显示这一次的真实返回'}
            right={res ? <button className="btn btn-ghost" onClick={() => { navigator.clipboard?.writeText(res.output ?? ''); toast('已复制输出'); }}>复制</button> : undefined}>
            {needModel ? (
              <Empty main="还没有配置模型，无法试跑"
                why={`Playground 要真的调一次模型，需要先配置 OpenAI 兼容端点与密钥（后端返回：${err503 || '503 未配置模型'}）。`}
                action={<button className="btn btn-primary" onClick={() => nav('/settings/ai')}>去「AI 模型设置」配置</button>} />
            ) : notReady ? (
              <Empty main="Playground 接口还没就绪" why="后端 /api/v1/playground/run 返回 404/501；接口上线后这里就能直接跑。"
                action={<button className="btn" onClick={run}>重试</button>} />
            ) : runErr ? (
              <Empty main="运行失败" why={runErr} action={<button className="btn" onClick={run}>重试</button>} />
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
