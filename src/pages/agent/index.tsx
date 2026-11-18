// Agent 域：数据来自本平台自己的后端 /api/v1（OTLP 接入 + 本地存储）
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, type ATrace, type ATraceDetail, type AOverview, type AProblem, type ASession } from '../../data/agentApi';
import { Card, Drawer, Empty, Kpi, ms, nf, PageWrap, pct, Pill, SkeletonRows, Table, TabRow, TagChip, TimeRange, TitleRow, ts, tsFull, usd, Waterfall, NextSteps, p95Text, p95Approx } from '../../ui';
import type { Span } from '../../types';


type State<T> = { loading: boolean; error: string | null; data: T | null };
function useApi<T>(fn: () => Promise<T>, deps: unknown[]): State<T> & { reload: () => void } {
  const [st, setSt] = useState<State<T>>({ loading: true, error: null, data: null });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    setSt(s => ({ ...s, loading: true, error: null }));
    fn().then(d => alive && setSt({ loading: false, error: null, data: d }))
      .catch(e => alive && setSt({ loading: false, error: String(e.message ?? e), data: null }));
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { ...st, reload: () => setTick(t => t + 1) };
}

export default function AgentPage() {
  const nav = useNavigate();
  const [win, setWin] = useState('24h');
  const [tab, setTab] = useState('traces');
  const [sel, setSel] = useState<ATrace | null>(null);
  const [detail, setDetail] = useState<ATraceDetail | null>(null);

  const ov = useApi(() => agentApi.overview(win), [win]);
  const tr = useApi(() => agentApi.traces(win, 50), [win]);
  const pr = useApi(() => agentApi.problems(win), [win]);
  const se = useApi(() => agentApi.sessions(win, 50), [win]);

  useEffect(() => {
    if (!sel) { setDetail(null); return; }
    agentApi.trace(sel.trace_id).then(setDetail).catch(() => setDetail(null));
  }, [sel]);

  const spans: Span[] = useMemo(() => (detail?.spans ?? []).map(s => ({
    spanId: s.span_id, parentSpanId: s.parent_span_id, name: s.tool_name ? `${s.name} · ${s.tool_name}` : s.name,
    service: s.service, kind: (['llm', 'tool', 'agent', 'chain', 'db', 'cache', 'mq', 'rpc', 'entry'].includes(s.kind) ? s.kind : 'internal') as Span['kind'],
    start: s.start_ms, duration: s.duration_ms, status: s.status === 'error' ? 'error' : 'ok',
    source: 'obs', attrs: { model: s.model ?? '', tool: s.tool_name ?? '', tokens: `${s.input_tokens ?? 0}/${s.output_tokens ?? 0}`, cost: s.cost_usd ?? 0 },
  })), [detail]);

  const o = ov.data?.overview;
  const err = ov.error || tr.error;

  return (
    <PageWrap>
      <TitleRow
        title="Agent 可观测"
        actions={<><button className="btn" onClick={() => { ov.reload(); tr.reload(); pr.reload(); se.reload(); }}>刷新</button></>}
      />
      <div className="queryrow">
        <TimeRange value={win} onChange={setWin}
          extra={<button className={'btn btn-ghost' + (win === '30d' ? ' btn-primary' : '')} onClick={() => setWin('30d')}>过去 30 天</button>} />
        <span className="spacer" />
        
      </div>

      <div className="pad fill" style={{ overflow: 'auto' }}>
        {err && <Card title="加载失败"><div className="row" style={{ gap: 10 }}><span style={{ color: 'var(--bad)' }}>{err}</span><button className="btn" onClick={ov.reload}>重试</button></div></Card>}

        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="链路数" value={o ? nf(o.traces) : '—'} foot={win} actions={false} />
          <Kpi label="Span 数" value={o ? nf(o.spans) : '—'} foot="含子 span" actions={false} />
          <Kpi label="链路错误率" value={o ? pct(o.error_rate) : '—'} tone={o && o.error_rate > 10 ? 'bad' : 'warn'} foot={o ? `${nf(o.errors)} 条失败` : ''} actions={false} />
          <Kpi label="p95 延迟" value={o ? p95Text(o.p95, win) : '—'} foot="端到端" actions={false} />
          <Kpi label="成本" value={o ? `${usd(o.cost_usd)}` : '—'} foot="按模型价目表" actions={false} />
          <Kpi label="Token" value={o ? nf(o.tokens) : '—'} foot="输入 + 输出" actions={false} />
        </div>

        <TabRow
          tabs={[['traces', '链路', ov.data ? nf(ov.data.overview.traces) : ''], ['problems', '问题', pr.data ? String(pr.data.problems.length) : ''], ['sessions', '会话', se.data ? nf(se.data.total) : ''], ['models', '模型与工具']]}
          value={tab} onChange={setTab}
        />

        <div style={{ paddingTop: 10 }}>
          {tab === 'traces' && (
            <Card title="最近链路" sub={`最近 ${tr.data?.traces.length ?? 0} 条 · 共 ${nf(ov.data?.overview.traces ?? 0)} 条`}>
              {tr.loading && <SkeletonRows n={8} />}
              {!tr.loading && (tr.data?.traces.length ?? 0) === 0 && <Empty main="该时间窗内没有链路" why="换一个时间范围试试" />}
              {!tr.loading && (tr.data?.traces.length ?? 0) > 0 && (
                <Table<ATrace>
                  dense
                  rowTone={r => (r.error_count > 0 ? 'bad' : 'ok')}
                  cols={[
                    { key: 'trace_id', label: 'trace_id', render: r => (
                      // 可点的链路要能点：原来只是一段只读 mono 文本
                      <a className="link mono" title={r.trace_id} onClick={e => { e.stopPropagation(); nav('/trace/' + r.trace_id + '?type=llm'); }}>{r.trace_id.slice(0, 16)}</a>
                    ) },
                    { key: 'agent', label: 'agent' },
                    { key: 'name', label: '入口 span' },
                    { key: 'duration_ms', label: '耗时', right: true, sortable: true, render: r => ms(r.duration_ms) },
                    { key: 'span_count', label: 'span', right: true, sortable: true },
                    { key: 'error_count', label: '错误', right: true, render: r => (r.error_count ? <span style={{ color: 'var(--bad)', fontWeight: 700 }}>{r.error_count}</span> : '0') },
                    { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => (r.cost_usd ? `${usd(r.cost_usd)}` : '—') },
                    { key: 'models', label: '模型', render: r => <span className="row" style={{ gap: 4 }}>{(r.models ?? []).slice(0, 2).map(m => <TagChip key={m} k="model" v={m} />)}</span> },
                  ]}
                  rows={tr.data?.traces ?? []}
                  onRow={setSel}
                />
              )}
            </Card>
          )}

          {tab === 'problems' && (
            <Card title="自动诊断" sub="规则引擎 + 根因分析自动生成">
              {pr.loading && <SkeletonRows n={5} />}
              {!pr.loading && (pr.data?.problems.length ?? 0) === 0 && <Empty main="没有活跃问题" why="当前时间窗内未触发规则" />}
              {!pr.loading && (pr.data?.problems.length ?? 0) > 0 && (
                <Table<AProblem>
                  rowTone={r => (r.severity === 'critical' ? 'bad' : r.severity === 'warning' ? 'warn' : undefined)}
                  cols={[
                    { key: 'severity', label: '级别', render: r => <Pill state={r.severity === 'critical' ? 'bad' : r.severity === 'warning' ? 'warn' : 'nodata'}>{r.severity === 'critical' ? 'CRITICAL' : r.severity === 'warning' ? 'WARN' : 'INFO'}</Pill> },
                    { key: 'title', label: '问题' },
                    { key: 'service', label: '服务' },
                    { key: 'impact', label: '影响' },
                    { key: 'status', label: '状态', render: r => <Pill state="plain">{r.status}</Pill> },
                  ]}
                  rows={pr.data?.problems ?? []}
                />
              )}
            </Card>
          )}

          {tab === 'sessions' && (
            <Card title="会话" sub="多轮对话聚合（成本与错误按会话看）">
              {se.loading && <SkeletonRows n={8} />}
              {!se.loading && (se.data?.sessions?.length ?? 0) === 0 && <Empty main="没有会话" why="该时间窗内没有 session_id" />}
              {!se.loading && (se.data?.sessions?.length ?? 0) > 0 && (
                <Table<ASession>
                  dense
                  cols={[
                    { key: 'session_id', label: 'session_id', render: r => <span className="mono">{r.session_id.slice(0, 18)}</span> },
                    { key: 'user_id', label: '用户' },
                    { key: 'agent', label: 'agent' },
                    { key: 'turns', label: '轮次', right: true, sortable: true },
                    { key: 'traces', label: '链路', right: true, sortable: true },
                    { key: 'error_count', label: '错误', right: true, render: r => (r.error_count ? <span style={{ color: 'var(--bad)', fontWeight: 700 }}>{r.error_count}</span> : '0') },
                    { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => (r.cost_usd ? `${usd(r.cost_usd)}` : '—') },
                    { key: 'start_ms', label: '开始', render: r => ts(r.start_ms) },
                  ]}
                  rows={se.data?.sessions ?? []}
                />
              )}
            </Card>
          )}

          {tab === 'models' && (
            <div className="grid2">
              <Card title="按模型" sub="调用量 · 成本 · p95">
                <Table<NonNullable<AOverview['by_model']>[number]>
                  dense
                  cols={[
                    { key: 'key', label: '模型' },
                    { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(r.count) },
                    { key: 'p95', label: 'p95', right: true, render: r => <span title={p95Approx(win) ? '>24h 窗口用直方图估算' : '精确分位'}>{p95Text(r.p95, win)}</span> },
                    { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => `${usd(r.cost_usd)}` },
                    { key: 'share', label: '占比', right: true, render: r => pct(r.share) },
                  ]}
                  rows={ov.data?.by_model ?? []}
                />
              </Card>
              <Card title="按工具" sub="调用量 · 错误 · p95">
                <Table<NonNullable<AOverview['by_tool']>[number]>
                  dense
                  cols={[
                    { key: 'key', label: '工具' },
                    { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(r.count) },
                    { key: 'errors', label: '错误', right: true, render: r => (r.errors ? <span style={{ color: 'var(--bad)' }}>{r.errors}</span> : '0') },
                    { key: 'p95', label: 'p95', right: true, render: r => <span title={p95Approx(win) ? '>24h 窗口用直方图估算' : '精确分位'}>{p95Text(r.p95, win)}</span> },
                    { key: 'share', label: '占比', right: true, render: r => pct(r.share) },
                  ]}
                  rows={ov.data?.by_tool ?? []}
                />
              </Card>
            </div>
          )}
        </div>
      </div>

      {sel && (
        <Drawer
          title={<span className="row" style={{ gap: 8 }}><span className="mono" style={{ fontSize: 12 }}>{sel.trace_id}</span>
            <Pill state={sel.error_count ? 'bad' : 'ok'}>{sel.error_count ? 'error' : 'ok'}</Pill>
            <span className="dim" style={{ fontSize: 12 }}>{ms(sel.duration_ms)}</span></span>}
          onClose={() => setSel(null)} width={980}>
          <div className="row" style={{ gap: 6, padding: '10px 16px', flexWrap: 'wrap', borderBottom: '1px solid var(--line)' }}>
            <TagChip k="agent" v={sel.agent || '—'} />
            <TagChip k="service" v={sel.service} />
            <TagChip k="span" v={String(sel.span_count)} />
            <TagChip k="tokens" v={`${nf(sel.input_tokens)}/${nf(sel.output_tokens)}`} />
            <TagChip k="成本" v={`${usd((sel.cost_usd ?? 0))}`} />
            <span className="spacer" />
            <span className="dim" style={{ fontSize: 12 }}>{tsFull(sel.start_ms)}</span>
          </div>
          {!detail && <div className="pad"><SkeletonRows n={6} /></div>}
          {detail && <Waterfall spans={spans} />}
          {detail?.bottleneck && <div className="pad dim" style={{ fontSize: 12 }}>瓶颈：{detail.bottleneck}</div>}
        </Drawer>
      )}
      <NextSteps items={[
        ['看话题聚类', () => nav('/patterns')],
        ['看低分评估', () => nav('/quality?tab=scores')],
      ]} />
    </PageWrap>
  );
}
