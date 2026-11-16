// AI 助手（Copilot）：上下文感知 + SSE 流式；没有模型时用「离线分析」直接读后端出结论。
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi } from '../data/agentApi';

interface Step { index: number; tool?: string; duration_ms?: number; summary?: string; error?: string }
interface Msg { role: 'user' | 'assistant'; text: string; refs?: string[]; followups?: string[]; steps?: Step[] }

const SUGGEST: Record<string, string[]> = {
  traces: ['这批错误集中在哪个服务？', '最慢的三个工具是什么？', '错误率和昨天比怎么样？'],
  trace: ['这条链路卡在哪一步？', '和健康基线差多少？', '哪个 span 是根因？'],
  problems: ['现在最该先处理哪个问题？', '这些问题有共同的根因吗？', '哪些问题影响面最大？'],
  problem: ['根因是什么？有证据吗？', '影响面有多大？', '先做什么能止血？'],
  alerts: ['有哪些活跃告警？', '这条规则为什么反复触发？'],
  quality: ['评估通过率怎么样？', '哪些评估器最不稳定？'],
  platform: ['成本主要花在哪？', '哪个模型最贵？'],
  overview: ['现在系统健康吗？', '错误率为什么升高？', '成本花在哪？'],
};

function parseWin(w: string): number {
  const m = /^(\d+)([hdm])$/.exec(w);
  if (!m) return 3 * 3600_000;
  const n = Number(m[1]);
  return m[2] === 'h' ? n * 3600_000 : m[2] === 'd' ? n * 86400_000 : n * 60_000;
}

// 路由是复数（problems/alerts），后端 pack 只认单数
function singular(kind: string): string {
  const map: Record<string, string> = {
    problems: 'problem', alerts: 'alert', traces: 'trace', sessions: 'session',
    apps: 'app', experiments: 'experiment', prompts: 'prompt',
  };
  return map[kind] ?? kind;
}

// 从 hash 里取出路由和查询参数，作为“我在看什么”的上下文
function useContextPack() {
  const hash = window.location.hash.replace(/^#\/?/, '');
  const [path, qs] = hash.split('?');
  const sp = new URLSearchParams(qs ?? '');
  const seg = path.split('/');
  return {
    route: path || 'overview',
    kind: seg[0] ?? '',
    id: seg[1] ?? '',
    filter: sp.get('query') ?? '',
    from: sp.get('from') ?? '',
    to: sp.get('to') ?? '',
  };
}

export default function Copilot() {
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<{ enabled: boolean; model?: string; base_url?: string; mode?: string } | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [steps, setSteps] = useState<Step[]>([]);
  const [ctxKey, setCtxKey] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const esRef = useRef<EventSource | null>(null);

  const ctx = useMemo(() => useContextPack(), [ctxKey, open]);

  useEffect(() => {
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<{ prompt?: string }>).detail;
      setOpen(true);
      if (detail?.prompt) { setInput(detail.prompt); }
    };
    window.addEventListener('copilot:open', onOpen);
    const onHash = () => setCtxKey(k => k + 1);
    window.addEventListener('hashchange', onHash);
    return () => { window.removeEventListener('copilot:open', onOpen); window.removeEventListener('hashchange', onHash); };
  }, []);

  useEffect(() => {
    fetch('/api/v1/ai/status').then(r => r.json()).then(setStatus).catch(() => setStatus({ enabled: false }));
  }, []);
  useEffect(() => { boxRef.current?.scrollTo({ top: 1e9 }); }, [msgs]);
  useEffect(() => { if (!open) esRef.current?.close(); }, [open]);

  // 会话留在 sessionStorage：刷新页面不丢
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem('obs:copilot');
      if (saved) setMsgs(JSON.parse(saved) as Msg[]);
    } catch { /* ignore */ }
  }, []);
  useEffect(() => {
    try { sessionStorage.setItem('obs:copilot', JSON.stringify(msgs.slice(-20))); } catch { /* ignore */ }
  }, [msgs]);

  const push = (m: Msg) => setMsgs(x => [...x, m]);
  const patchLast = (fn: (m: Msg) => Msg) => setMsgs(x => {
    const copy = x.slice();
    const last = copy.length - 1;
    if (last >= 0) copy[last] = fn(copy[last]);
    return copy;
  });

  // ---------- 离线分析：没有模型也能给出真结论（读的是同一批接口） ----------
  const offline = async (kind: 'problems' | 'alert' | 'alertctx' | 'slow' | 'cost' | 'errors') => {
    setBusy(true);
    setSteps([]);
    const steps: Step[] = [];
    let text = '';
    let refs: string[] = [];
    let followups: string[] = [];
    try {
      if (kind === 'problems') {
        steps.push({ index: 1, tool: 'GET /problems', summary: '拉当前问题列表' });
        const r = await agentApi.problems('24h');
        const open_ = (r.problems ?? []).filter(p => p.status !== 'closed');
        text = open_.length
          ? `当前有 ${open_.length} 个未恢复问题（24h）。按影响面排序：\n` +
            open_.slice(0, 4).map((p, i) => `${i + 1}. ${p.title} — ${p.impact ?? '影响面未知'}（${p.severity}）`).join('\n')
          : '24 小时内没有未恢复的问题。';
        refs = open_.slice(0, 4).map(p => 'problem:' + p.id);
        followups = ['哪些问题影响面最大？', '现在错误率是多少？'];
      } else if (kind === 'alert' || kind === 'alertctx') {
        steps.push({ index: 1, tool: 'GET /alerts', summary: '活跃告警' });
        const r = await agentApi.alerts('24h');
        const act = (r.alerts ?? []).filter(x => x.status === 'open');
        if (!act.length) text = '24 小时内没有活跃告警。';
        else {
          text = `有 ${act.length} 条活跃告警：\n` + act.slice(0, 5).map(a => `· ${a.rule_name}：${a.message}`).join('\n');
          refs = act.slice(0, 4).map(a => 'alert:' + a.id);
        }
        followups = ['这些问题有共同根因吗？', '成本花在哪？'];
      } else if (kind === 'slow') {
        steps.push({ index: 1, tool: 'GET /traces?order=duration', summary: '找最慢链路' });
        const r = await agentApi.tracesQuery('6h', 'duration:>3000', 5);
        const list = r.traces ?? [];
        text = list.length
          ? `近 6 小时有 ${r.total ?? list.length} 条 >3s 的链路。最慢几条：\n` +
            list.slice(0, 3).map(t => `· ${t.service} ${t.name} ${Math.round(t.duration_ms)}ms（${t.error_count ? t.error_count + ' 个错误' : '无错误'}）`).join('\n') +
            '\n建议先看第一条瀑布，定位是模型调用还是工具在等。'
          : '近 6 小时没有超过 3s 的链路。';
        refs = list.slice(0, 3).map(t => 'trace:' + t.trace_id);
        followups = ['这条链路卡在哪一步？', '错误集中在哪个服务？'];
      } else if (kind === 'cost') {
        steps.push({ index: 1, tool: 'GET /platform/cost', summary: '成本分摊' });
        const c = await agentApi.cost('24h');
        const top = (c.by_agent ?? [])[0];
        const models = (c.by_model ?? []).filter(m => Number(m.cost_usd ?? 0) > 0).slice(0, 3);
        text = `近 24 小时总成本 $${Number(c.total_cost_usd ?? 0).toFixed(2)}。\n` +
          (top ? `最贵 Agent：${top.key} $${Number(top.cost_usd ?? 0).toFixed(2)}（${(Number(top.share ?? 0)).toFixed(1)}%）\n` : '') +
          (models.length ? '模型分摊：\n' + models.map(m => `· ${m.key} $${Number(m.cost_usd ?? 0).toFixed(2)}`).join('\n') : '');
        followups = ['哪个模型最贵？', '降本从哪里下手？'];
      } else {
        steps.push({ index: 1, tool: 'GET /facets', summary: '错误分布' });
        const f = await agentApi.facets('6h', 'status:error');
        const svc = f.facets.find(g => g.field === 'service');
        const kinds = f.facets.find(g => g.field === 'kind');
        text = '按错误 span 统计的服务分布：\n' +
          (svc?.items ?? []).slice(0, 4).map(i => `· ${i.value}：${i.count} 次（错误率 ${(i.rate ?? 0).toFixed(1)}%）`).join('\n') +
          (kinds ? '\n\n按类型：' + (kinds.items ?? []).slice(0, 3).map(i => `${i.value} ${i.count}`).join('、') : '');
        followups = ['最慢的三个工具是什么？', '现在最该先处理哪个问题？'];
      }
    } catch (e) {
      text = '分析失败：' + String((e as Error).message ?? e);
    }
    setSteps(steps);
    patchLast(m => ({ ...m, text, refs, followups }));
    setBusy(false);
  };

  const suggests = (SUGGEST[ctx.kind] ?? SUGGEST.traces).slice(0, 3);

  // 在实体详情页提问时，先答“这个对象”的问题（问题根因/告警上下文/这条链路）
  const entityAnswer = async (q: string): Promise<boolean> => {
    const k = singular(ctx.kind);
    if (!ctx.id) return false;
    const wantRoot = /根因|为什么|原因|证据|影响/.test(q);
    try {
      if (k === 'problem' && wantRoot) {
        setSteps([{ index: 1, tool: 'GET /problems/{id}', summary: '读根因与证据' }]);
        const c = await agentApi.problemContext(ctx.id);
        const rc = c.root_cause ?? {};
        const h = rc.hypotheses?.[0];
        patchLast(m => ({
          ...m,
          text: `${c.problem.title}\n\n${rc.summary ?? c.problem.root_cause ?? '暂无根因'}` +
            (h ? `\n\n首要候选（置信度 ${(h.confidence * 100).toFixed(0)}%）：${h.title}\n${h.detail}` : '') +
            (rc.root_entity ? `\n\n根因实体：${rc.root_entity.type}:${rc.root_entity.name}` : ''),
          refs: [`problem:${c.problem.id}`, ...(rc.first_bad?.trace_id ? [`trace:${rc.first_bad.trace_id}`] : [])],
          followups: ['影响面有多大？', '先做什么能止血？'],
        }));
        return true;
      }
      if (k === 'alert' && wantRoot) {
        setSteps([{ index: 1, tool: 'GET /alerts/{id}/context', summary: '读告警上下文' }]);
        const c = await agentApi.alertContext(ctx.id);
        patchLast(m => ({
          ...m,
          text: `${c.alert.rule_name}：${c.alert.message}\n\n${c.root_cause?.summary ?? '暂无根因归纳'}` +
            ((c.errors ?? []).length ? `\n\n主要错误：${(c.errors ?? []).slice(0, 3).map(e => `${e.type}（${e.count} 次）`).join('、')}` : ''),
          refs: [`alert:${c.alert.id}`, ...(c.traces?.[0] ? [`trace:${c.traces[0].trace_id}`] : [])],
          followups: ['这些问题有共同根因吗？', '成本花在哪？'],
        }));
        return true;
      }
      if (k === 'trace' && (wantRoot || /卡|慢|哪一步|瓶颈/.test(q))) {
        setSteps([{ index: 1, tool: 'GET /traces/{id}', summary: '读瀑布与瓶颈' }]);
        const d = await agentApi.trace(ctx.id);
        const bn = (d as unknown as { bottleneck?: { span_id?: string; name?: string; service?: string; self_ms?: number } }).bottleneck;
        patchLast(m => ({
          ...m,
          text: bn
            ? `这条链路最耗时的是 ${bn.name}（${bn.service}），自身耗时 ${Math.round(bn.self_ms ?? 0)}ms。\n建议先看它的输入输出，再决定是模型还是工具在等。`
            : '这条链路没有明显的单点瓶颈，耗时分散在多个 span。',
          refs: [`trace:${ctx.id}`],
          followups: ['和健康基线差多少？', '错误集中在哪个服务？'],
        }));
        return true;
      }
    } catch { /* 回落到通用离线分析 */ }
    return false;
  };

  // 没接模型时把问题映射到一种离线分析，避免演示到第二问就 503
  const routeOffline = (q: string): Parameters<typeof offline>[0] => {
    if (/告警|静默|通知/.test(q)) return 'alert';
    if (/成本|花在|贵|省钱|token/i.test(q)) return 'cost';
    if (/慢|延迟|耗时|卡|p95/i.test(q)) return 'slow';
    if (/问题|故障|根因|影响/.test(q)) return 'problems';
    return 'errors';
  };

  const send = async (text?: string) => {
    const q = (text ?? input).trim();
    if (!q || busy) return;
    setInput(''); setSteps([]);
    push({ role: 'user', text: q });
    push({ role: 'assistant', text: '' });
    if (!status?.enabled) {
      // 离线模式：优先回答“当前这个对象”，否则按问题关键词路由；都读后端
      const handled = await entityAnswer(q);
      if (!handled) await offline(routeOffline(q));
      patchLast(m => ({ ...m, text: m.text + '\n\n（离线分析：未接入模型，以上由规则读后端数据得出）' }));
      return;
    }
    setBusy(true);

    const payload = {
      q,
      route: ctx.route,
      kind: singular(ctx.kind),
      id: ctx.id,
      filter: ctx.filter,
      from_ms: ctx.from ? Date.now() - parseWin(ctx.from) : 0,
      to_ms: ctx.to ? Date.now() : Date.now(),
      history: msgs.filter(m => m.text).slice(-6).map(m => ({ role: m.role, content: m.text })),
    };
    esRef.current?.close();
    const es = new EventSource('/api/v1/ai/chat?payload=' + encodeURIComponent(JSON.stringify(payload)));
    esRef.current = es;
    es.addEventListener('step_start', (ev) => {
      const st = JSON.parse((ev as MessageEvent).data) as Step;
      setSteps(x => [...x, st]);
    });
    es.addEventListener('step_end', (ev) => {
      const st = JSON.parse((ev as MessageEvent).data) as Step;
      setSteps(x => x.map(s => (s.index === st.index ? { ...s, ...st } : s)));
    });
    es.addEventListener('answer', (ev) => {
      const d = JSON.parse((ev as MessageEvent).data);
      const a = d.answer ?? {};
      patchLast(m => ({ ...m, text: a.answer ?? '(空回答)', refs: a.refs ?? [], followups: a.followups ?? [] }));
      setBusy(false);
      es.close();
    });
    es.addEventListener('error', (ev) => {
      let msg = '回答失败';
      try { msg = JSON.parse((ev as MessageEvent).data).message || msg; } catch { /* transport */ }
      patchLast(m => ({ ...m, text: m.text || `[${msg}]` }));
      setBusy(false);
      es.close();
    });
    es.onerror = () => { setBusy(false); es.close(); };
  };

  // refs 是可点击的：trace:<id> / problem:<id> / alert:<id>
  const refLink = (r: string) => {
    const [kind, ...rest] = r.split(':');
    const id = rest.join(':');
    if (kind === 'trace') return '/trace/' + id;
    if (kind === 'problem') return '/problems/' + id;
    if (kind === 'alert') return '/alerts/' + id;
    return '';
  };

  return (
    <>
      <button className="btn" onClick={() => setOpen(o => !o)} title="AI 助手">AI 助手</button>
      {open && (
        <aside className="copilot">
          <header className="copilot-head">
            <div className="row" style={{ gap: 8 }}>
              <b style={{ fontSize: 13 }}>AI 助手</b>
              {status && <span className="pill plain">{status.enabled ? (status.model || '已启用') : '离线分析'}</span>}
            </div>
            <div className="row" style={{ gap: 4 }}>
              {msgs.length > 0 && <button className="btn btn-ghost" onClick={() => { setMsgs([]); sessionStorage.removeItem('obs:copilot'); }}>清空</button>}
              <button className="btn btn-ghost" onClick={() => setOpen(false)}>✕</button>
            </div>
          </header>

          <div className="cp-ctx">
            正在看：<span className="mono">{ctx.route}</span>
            {ctx.filter && <> · <span className="mono">{ctx.filter}</span></>}
          </div>

          <div className="copilot-body" ref={boxRef}>
            {msgs.length === 0 && (
              <>
                <div className="dim" style={{ fontSize: 12, padding: '4px 12px 8px' }}>
                  {status?.enabled ? '可以直接问数据问题，回答会引用具体链路/问题。' : '未接入模型：下面四个是**离线分析**，直接读后端数据出结论。'}
                </div>
                <div className="cp-sugs" style={{ padding: '0 12px' }}>
                  <button className="btn btn-ghost" style={{ fontSize: 11.5, height: 26 }} onClick={() => { push({ role: 'user', text: '现在有哪些问题？' }); push({ role: 'assistant', text: '' }); offline('problems'); }}>现在有哪些问题？</button>
                  <button className="btn btn-ghost" style={{ fontSize: 11.5, height: 26 }} onClick={() => { push({ role: 'user', text: '错误集中在哪？' }); push({ role: 'assistant', text: '' }); offline('errors'); }}>错误集中在哪？</button>
                  <button className="btn btn-ghost" style={{ fontSize: 11.5, height: 26 }} onClick={() => { push({ role: 'user', text: '最慢的链路是哪些？' }); push({ role: 'assistant', text: '' }); offline('slow'); }}>最慢的链路是哪些？</button>
                  <button className="btn btn-ghost" style={{ fontSize: 11.5, height: 26 }} onClick={() => { push({ role: 'user', text: '成本花在哪？' }); push({ role: 'assistant', text: '' }); offline('cost'); }}>成本花在哪？</button>
                </div>
              </>
            )}

            {msgs.map((m, i) => (
              <div key={i} className={'msg ' + m.role}>
                <div className="msg-role">{m.role === 'user' ? '我' : 'AI'}</div>
                <div className="msg-text" style={{ whiteSpace: 'pre-wrap' }}>{m.text || (busy && i === msgs.length - 1 ? '…' : '')}</div>
                {m.role === 'assistant' && i === msgs.length - 1 && steps.length > 0 && (
                  <div className="cp-steps">
                    {steps.map(st => (
                      <div key={st.index} className={'cp-step' + (st.error ? ' err' : '')}>
                        <span className="cp-step-n">{st.index}</span>
                        <span className="cp-step-tool mono">{st.tool}</span>
                        {st.summary && <span className="cp-step-sum">{st.summary}</span>}
                        {st.duration_ms != null && <span className="cp-step-ms">{Math.round(Number(st.duration_ms))}ms</span>}
                      </div>
                    ))}
                  </div>
                )}
                {(m.refs ?? []).length > 0 && (
                  <div className="cp-refs">
                    <div className="dim" style={{ fontSize: 11, marginBottom: 4 }}>引用</div>
                    {(m.refs ?? []).map(r => {
                      const to = refLink(r);
                      return (
                        <div key={r} className="cp-ref mono" style={{ cursor: to ? 'pointer' : 'default' }}
                          onClick={() => { if (to) { nav(to); setOpen(false); } }}>{r}</div>
                      );
                    })}
                  </div>
                )}
                {(m.followups ?? []).length > 0 && (
                  <div className="cp-sugs">
                    {(m.followups ?? []).map(f => (
                      <button key={f} className="btn btn-ghost" style={{ fontSize: 11, height: 24 }} onClick={() => send(f)}>{f}</button>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>

          {msgs.length > 0 && (
            <div className="cp-sugs" style={{ padding: '0 12px 6px' }}>
              {suggests.map(s => (
                <button key={s} className="btn btn-ghost" style={{ fontSize: 11, height: 24 }} onClick={() => send(s)}>{s}</button>
              ))}
            </div>
          )}

          {!status?.enabled && (
            <div className="cp-hint">
              离线分析不需要模型；接入模型后可按 route/{"{"}kind,id{"}"}/filter 带上下文提问。
            </div>
          )}

          <div className="copilot-foot">
            <input className="input" value={input} onChange={e => setInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') send(); }} placeholder={status?.enabled ? '问点什么…（Enter 发送）' : '问点什么…（未接模型时走离线分析）'} />
            {busy
              ? <button className="btn" onClick={() => { esRef.current?.close(); setBusy(false); }}>停止</button>
              : <button className="btn btn-primary" disabled={!input.trim()} onClick={() => send()}>发送</button>}
          </div>
        </aside>
      )}
    </>
  );
}
