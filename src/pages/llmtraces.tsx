// LLM 链路：LLM Observability 的主视图（不是通用 trace 表加个过滤）
// 列 = 模型 / Token / 成本 / 工具数 / 评估状态；侧栏 = model / prompt / agent 分面
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AskAI } from '../components/AskAI';
import { setCopilotFacts } from '../data/copilot';
import { agentApi, type AScore, type ATrace, type Row, type SeriesPoint } from '../data/agentApi';
import { Card, Chart, Empty, ErrorState, Facets, Field, Kpi, Modal, NextSteps, PageWrap, Pill, Select, SkeletonRows, Table, TimeRange, TitleRow, ms, nf, p95Text, toast, usd, pct } from '../ui';
import { errText } from '../hooks';
import type { FacetGroup } from '../ui';
import { SavedViews, type SavedView, SAVED_KEY } from '../components/SavedViews';

const QUEUE_LABEL: Record<string, string> = { q_refund: '退款回答复核', q_pii: 'PII 泄漏复核', q_toolerr: '工具失败归因' };

const GROUP_LABEL: Record<string, string> = { model: '模型', prompt: 'Prompt', agent: 'Agent', service: '服务' };

const PRESETS: [string, string][] = [
  ['kind:llm', 'LLM 调用'],
  ['kind:llm status:error', '失败的 LLM 调用'],
  ['kind:tool', '工具调用'],
  ['kind:llm finish_reason:length', '被截断的输出'],
];

export default function LLMTraces() {
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const [win, setWin] = useState(sp.get('win') ?? '6h');
  const [q, setQ] = useState(sp.get('query') ?? 'kind:llm');
  const [draft, setDraft] = useState(q);
  const [rows, setRows] = useState<ATrace[]>([]);
  const [total, setTotal] = useState(0);
  const [facets, setFacets] = useState<FacetGroup[]>([]);
  const [facetLoading, setFacetLoading] = useState(true);
  const [series, setSeries] = useState<SeriesPoint[]>([]);
  const [scores, setScores] = useState<Record<string, AScore[]>>({});
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [page, setPage] = useState(0);
  // 每 10s 自动刷新：新数据到了要自己出现，不能靠人手刷
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick(v => v + 1), 10_000);
    return () => clearInterval(t);
  }, []);
  // 分组就地渲染（不再跳到链路探索）：选了维度就在下面出一张分组表
  const [group, setGroup] = useState<string>(() => new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('group') ?? '');
  const [groupRows, setGroupRows] = useState<Row[]>([]);
  const [groupErr, setGroupErr] = useState('');
  // 保存视图（与链路探索同一套存储，视图可跨页复用）
  const [saved, setSaved] = useState<SavedView[]>(() => {
    try { return JSON.parse(localStorage.getItem(SAVED_KEY) ?? '[]') as SavedView[]; } catch { return []; }
  });
  useEffect(() => { try { localStorage.setItem(SAVED_KEY, JSON.stringify(saved)); } catch { /* ignore */ } }, [saved]);
  const [queueFor, setQueueFor] = useState<ATrace | null>(null);
  const [queueName, setQueueName] = useState('q_refund');
  const pageSize = 50;

  useEffect(() => {
    const next = new URLSearchParams(sp);
    if (win === '6h') next.delete('win'); else next.set('win', win);
    if (q) next.set('query', q); else next.delete('query');
    if (group) next.set('group', group); else next.delete('group');
    setSp(next, { replace: true });
    setDraft(q);
  }, [win, q, page, group]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let alive = true;
    setLoading(true);
    agentApi.tracesQuery(win, q, pageSize, page * pageSize, null, null, true)
      .then(t => { if (!alive) return; setRows(t.traces ?? []); setTotal(t.total ?? 0); setErr(''); })
      .catch(e => alive && setErr(errText(e)))
      .finally(() => alive && setLoading(false));
    agentApi.series(win, { query: q }).then(s => alive && setSeries(s.series ?? [])).catch(() => {});
    if (group) {
      agentApi.analytics(win, group, q)
        .then(r => { if (alive) { setGroupRows((r.rows ?? []) as Row[]); setGroupErr(''); } })
        .catch(e => { if (alive) { setGroupRows([]); setGroupErr(errText(e)); } });
    } else { setGroupRows([]); setGroupErr(''); }
    setFacetLoading(true);
    agentApi.facets(win, q, 'trace').then(f => alive && setFacets((f.facets ?? []).map(g => ({
      title: g.field,
      items: g.items.slice(0, 40).map(i => ({ label: i.value, count: i.count, rate: i.rate, outlier: i.outlier })),
    })))).catch(() => {}).finally(() => alive && setFacetLoading(false));
    agentApi.scores(win).then(s => {
      if (!alive) return;
      const m: Record<string, AScore[]> = {};
      for (const sc of s.scores ?? []) (m[sc.trace_id] ??= []).push(sc);
      setScores(m);
    }).catch(() => {});
    return () => { alive = false; };
    }, [win, q, page, group, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  const kpis = useMemo(() => {
    const calls = rows.length;
    const tokens = rows.reduce((a, r) => a + (r.input_tokens ?? 0) + (r.output_tokens ?? 0), 0);
    const cost = rows.reduce((a, r) => a + (r.cost_usd ?? 0), 0);
    const errs = rows.reduce((a, r) => a + (r.error_count ?? 0), 0);
    const lat = calls ? rows.reduce((a, r) => a + r.duration_ms, 0) / calls : 0;
    const models = new Set(rows.flatMap(r => r.models ?? []));
    return { calls, tokens, cost, errs, lat, models: models.size };
  }, [rows]);

  // 把当前视图事实发布给助手（表格里的成本/KPI 与助手看到的一致）
  useEffect(() => {
    setCopilotFacts({ chips: [`${nf(total)} 次调用`, `$${kpis.cost.toFixed(4)}`, `${win} 窗口`] });
  }, [total, kpis.cost, win]);

  // 每条链路取“最差一条评分”，用于表格里的评估列
  const worst = (id: string) => {
    const list = scores[id];
    if (!list || !list.length) return null;
    return list.reduce((a, b) => (b.score < a.score ? b : a));
  };

  const failedTurns = rows.filter(r => (r.error_count ?? 0) > 0 || (worst(r.trace_id)?.score ?? 1) < 0.7).length;

  return (
    <PageWrap>
      <TitleRow title={<span className="row" style={{ gap: 8 }}>LLM 链路<span className="dim" style={{ fontSize: 12, fontWeight: 400 }}>按模型 / Prompt / Token 看调用</span></span>}
        actions={<span className="dim" style={{ fontSize: 12 }}>{nf(total)} 条链路</span>} />

      <div className="queryrow" style={{ flexWrap: 'wrap', rowGap: 6 }}>
        <div className="q-input" style={{ flex: '0 1 380px' }}>
          <input className="input" value={draft} onChange={e => setDraft(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { setQ(draft.trim()); } }}
            placeholder="kind:llm status:error（Enter 运行）" />
        </div>
        <button className="btn" style={{ height: 26 }} onClick={() => setQ(draft.trim())}>运行</button>
        <div className="seg">
          {PRESETS.map(([k, label]) => (
            <button key={k} className={q === k ? 'on' : ''} onClick={() => { setQ(k); setDraft(k); }}>{label}</button>
          ))}
        </div>
        <span className="spacer" />
        <select className="btn" style={{ height: 26, fontSize: 12 }} value={group}
          onChange={e => setGroup(e.target.value)}>
          <option value="">不分组</option>
          <option value="model">按模型</option>
          <option value="prompt">按 Prompt</option>
          <option value="agent">按 Agent</option>
          <option value="service">按服务</option>
        </select>
        <TimeRange value={win} onChange={setWin} />
      </div>

      <div className="pad" style={{ paddingTop: 10 }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="调用" value={nf(total)} foot={`列表显示前 ${rows.length} 条`} actions={false} />
          <Kpi label="平均延迟" value={ms(kpis.lat)} foot="按展示样本" actions={false} />
          <Kpi label="Token" value={nf(kpis.tokens)} foot="样本合计" actions={false} />
          <Kpi label="成本" value={usd(kpis.cost)} foot={`样本合计 · ${kpis.models} 个模型`} actions={false} />
          <Kpi label="异常/低分" value={String(failedTurns)} tone={failedTurns ? 'warn' : 'neutral'} foot="错误或评估不通过" actions={false} />
        </div>
        {series.length > 1 && (
          <Card title="调用量 · 错误" sub={`${win}`} >
            <Chart height={150} series={[
              { name: '调用', points: series.map(p => ({ ts: p.ts_ms, value: p.count })) },
              { name: '错误', points: series.map(p => ({ ts: p.ts_ms, value: p.errors })) },
            ]} />
          </Card>
        )}
      </div>

      {group && (
        <div style={{ padding: '0 12px 12px' }}>
          <Card title={`分组 · ${GROUP_LABEL[group] ?? group}`}
            sub="同一维度下的调用量/错误率/成本；点一行把取值加进查询">
            {groupErr ? <ErrorState msg={groupErr} onRetry={() => setGroup('')} /> : groupRows.length === 0 ? (
              <Empty main="该维度没有数据" why="换个时间窗，或先去掉部分过滤条件" />
            ) : (
              <Table<Row> dense
                onRow={r => { setPage(0); setQ(`${q} ${group}:${r.key}`.trim()); }}
                cols={[
                  { key: 'key', label: GROUP_LABEL[group] ?? group, render: r => <b className="mono">{r.key}</b> },
                  { key: 'count', label: '调用', right: true, sortable: true },
                  { key: 'errors', label: '错误', right: true, render: r => (r.errors ? <span style={{ color: 'var(--bad)' }}>{r.errors}</span> : '0') },
                  // 谁最差要看错误率，不只是错误条数
                  { key: 'rate', label: '错误率', right: true, render: r => pct(r.count ? (r.errors / r.count) * 100 : 0) },
                  { key: 'share', label: '占比', right: true, render: r => `${(r.share ?? 0).toFixed(1)}%` },
                  { key: 'p95', label: 'p95', right: true, render: r => p95Text(r.p95, win) },
                  { key: 'tokens', label: 'Token', right: true },
                  { key: 'cost_usd', label: '成本', right: true, render: r => usd(r.cost_usd) },
                ]}
                rows={groupRows} />
            )}
          </Card>
        </div>
      )}

      <div className="split" style={{ display: 'flex', gap: 10, padding: '0 12px 12px', alignItems: 'flex-start' }}>
        {facetLoading && facets.length === 0 ? (
          <aside className="facets"><div className="facet-group"><h5>分面</h5><div className="facet-row dim">加载中…</div></div></aside>
        ) : (
          <Facets groups={facets} unit="个 span" note="跟随查询收敛"
            onToggle={(f, v) => {
              const term = `${f}:${v}`;
              setPage(0);
              if (q.includes(term)) setQ(q.replace(term, '').replace(/\s+/g, ' ').trim());
              else setQ(`${q} ${term}`.trim());
            }}
            onExclude={(f, v) => { setPage(0); setQ(`${q} -${f}:${v}`.trim()); }} />
        )}
        <div style={{ flex: 1, minWidth: 0 }}>
          <Card title="LLM 调用" sub="点一行看瀑布与评估">
            {err ? <ErrorState msg={err} onRetry={() => setQ(q)} /> : loading ? <SkeletonRows n={8} /> : rows.length === 0 ? (
              <Empty main="没有 LLM 调用" why="换个窗口或去掉过滤条件" />
            ) : (
              <Table<ATrace> dense
                rowTone={r => (r.error_count ? 'bad' : (worst(r.trace_id)?.score ?? 1) < 0.7 ? 'warn' : 'ok')}
                cols={[
                  { key: 'start_ms', label: '时间', render: r => <span className="mono">{new Date(r.start_ms).toLocaleTimeString('zh-CN', { hour12: false })}</span> },
                  { key: 'agent', label: 'Agent' },
                  { key: 'session_id', label: '会话', render: r => (r.session_id
                    ? <a className="mono" onClick={e => { e.stopPropagation(); nav('/sessions/' + r.session_id); }}>{r.session_id.slice(-8)}</a>
                    : <span className="dim">—</span>) },
                  { key: 'preview_in', label: '输入', render: r => <span className="clamp1 mono dim" style={{ maxWidth: 240 }} title={r.preview_in}>{r.preview_in || '—'}</span> },
                  { key: 'preview_out', label: '输出', render: r => <span className="clamp1 dim" style={{ maxWidth: 240 }} title={r.preview_out}>{r.preview_out || '—'}</span> },
                  { key: 'models', label: '模型', render: r => <span className="mono">{(r.models ?? []).join(', ') || '—'}</span> },
                  { key: 'input_tokens', label: 'Token 入/出', right: true, sortable: true, render: r => `${nf(r.input_tokens ?? 0)} / ${nf(r.output_tokens ?? 0)}` },
                  { key: 'duration_ms', label: '耗时', right: true, sortable: true, render: r => ms(r.duration_ms) },
                  { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => usd(r.cost_usd ?? 0) },
                  { key: 'tools', label: '工具', render: r => (
                    (r.tools ?? []).length === 0 ? <span className="dim">—</span> : (
                      <span className="row" style={{ gap: 4 }} title={(r.tools ?? []).join(', ')}>
                        {(r.tools ?? []).slice(0, 2).map(t => (
                          <a key={t} className="mono" style={{ fontSize: 11 }}
                            onClick={e => { e.stopPropagation(); setQ(`kind:tool tool:${t}`); setPage(0); }}>{t}</a>
                        ))}
                        {(r.tools ?? []).length > 2 && <span className="dim" style={{ fontSize: 11 }}>+{(r.tools ?? []).length - 2}</span>}
                      </span>
                    )
                  ) },
                  { key: 'eval', label: '评估', render: r => {
                    const list = scores[r.trace_id] ?? [];
                    if (!list.length) return <span className="dim">未评估</span>;
                    const passed = list.filter(x => x.score >= (x.threshold ?? 0.7)).length;
                    const allPass = passed === list.length;
                    const w = worst(r.trace_id)!;
                    const title = list.map(x => `${x.evaluator}=${x.score.toFixed(2)}`).join(' ');
                    return <span title={title}><Pill state={allPass ? 'ok' : 'bad'}>{passed}/{list.length}{allPass ? '' : ' · ' + w.evaluator}</Pill></span>;
                  } },
                  { key: 'status', label: '状态', render: r => (r.error_count ? <Pill state="bad">{r.error_count} 错误</Pill> : <Pill state="ok">正常</Pill>) },
                ]}
                rows={rows}
                onRow={r => nav('/trace/' + r.trace_id + '?type=llm')}
                rowActions={r => (<>
                  <AskAI compact
                    entity={{ kind: 'LLM 调用', label: r.agent + ' · ' + (r.models ?? []).join(','), to: '/trace/' + r.trace_id + '?type=llm' }}
                    prompt={`这条 LLM 调用 ${r.trace_id}（${r.agent} / ${(r.models ?? []).join(',')}）为什么${r.error_count ? '失败' : '慢'}？要优化先改哪里？`}
                    facts={{ chips: [`${nf(total)} 次调用`, `$${(kpis.cost ?? 0).toFixed(4)}`, `${win} 窗口`] }} />
                  <button onClick={e => { e.stopPropagation(); setQueueFor(r); }}>加入标注队列</button>
                  <button onClick={e => { e.stopPropagation(); navigator.clipboard?.writeText(r.trace_id); toast('已复制 trace_id'); }}>复制 ID</button>
                </>)} />
            )}
          </Card>
          <div className="row" style={{ gap: 8, marginTop: 8 }}>
            <span className="dim" style={{ fontSize: 12 }}>第 {page + 1} / {Math.max(1, Math.ceil(total / pageSize))} 页</span>
            <button className="btn btn-ghost" disabled={page === 0} title={page === 0 ? '已经是第一页' : '上一页'} onClick={() => setPage(p => Math.max(0, p - 1))}>上一页</button>
            <button className="btn btn-ghost" disabled={(page + 1) * pageSize >= total} title={(page + 1) * pageSize >= total ? '已经是最后一页' : '下一页'} onClick={() => setPage(p => p + 1)}>下一页</button>
            <span className="spacer" />
            <button className="btn btn-ghost" onClick={() => nav(`/traces?query=${encodeURIComponent(q)}&win=${win}`)}>在链路探索中打开</button>
            <button className="btn btn-ghost" onClick={() => nav('/quality?tab=evals')}>去评估中心</button>
            <SavedViews views={saved} current={{ query: q, win }}
              onApply={v => { setQ(v.query); setWin(v.win); setPage(0); }}
              onChange={setSaved} />
          </div>
        </div>
      </div>
      {queueFor && (
        <Modal title="加入标注队列" onClose={() => setQueueFor(null)} footer={<>
          <button className="btn" onClick={() => setQueueFor(null)}>取消</button>
          <button className="btn btn-primary" onClick={async () => {
            try {
              await agentApi.enqueueAnnotation({
                queue: queueName, trace_id: queueFor.trace_id, service: queueFor.service,
                score: 0, reason: '人工挑选（来自 LLM 链路）',
              });
              toast(`已加入「${QUEUE_LABEL[queueName] ?? queueName}」`);
              setQueueFor(null);
            } catch (e) { toast('加入失败：' + errText(e)); }
          }}>加入</button>
        </>}>
          <Field label="链路"><span className="mono">{queueFor.trace_id}</span></Field>
          <Field label="队列">
            <Select value={queueName} onChange={setQueueName}
              options={[['q_refund', '退款回答复核'], ['q_pii', 'PII 泄漏复核'], ['q_toolerr', '工具失败归因']]} />
          </Field>
          <div className="dim" style={{ fontSize: 12 }}>加入后可去「AI 可观测 → 标注队列」逐条复核；复核结论会以 human 来源写回。</div>
          <div className="row" style={{ gap: 6, marginTop: 6 }}>
            <button className="btn btn-ghost" style={{ height: 24, fontSize: 11.5 }} onClick={() => nav('/annotations')}>打开标注队列 →</button>
          </div>
        </Modal>
      )}
        <NextSteps items={[['看低分/失败样本', () => nav('/quality?tab=scores')], ['按会话看多轮对话', () => nav('/sessions')]]} />
    </PageWrap>
  );
}
