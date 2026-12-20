// 智能体运行：真实执行单元清单 + 窗口内调用/错误/耗时/Token/会话。
// 数据来自 GET /api/v1/agents（服务端按 type / q 过滤），Dify 应用模式不冒充智能体。
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentsApi, type AgentRow } from '../data/aiExtrasApi';
import { namespaceName, useNamespaces } from '../data/namespaces';
import { errText, useUrlState } from '../hooks';
import { Card, Empty, ErrorState, Kpi, PageWrap, Pill, SkeletonRows, Table, TitleRow, ms, nf, pct } from '../ui';
import PaginationBar, { paginate } from '../components/PaginationBar';
import { EntityMark } from '../components/EntityMark';
import { agentTypeLabel } from '../components/traces/TraceTableView';
import { appModeLabel } from '../lib/appMode';

const TYPE_OPTS: [string, string][] = [['', '全部'], ['workflow', '工作流'], ['chatflow', '对话流'], ['agent', '智能体']];

function relTime(ms?: number) {
  if (!ms) return '—';
  const diff = Math.max(0, Date.now() - ms);
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return `${Math.max(1, Math.floor(diff / 60_000))} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  return `${Math.floor(diff / 86400_000)} 天前`;
}

function fullTime(ms?: number) {
  return ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '—';
}

export default function Agents({ embedded = false }: { embedded?: boolean } = {}) {
  useNamespaces();
  const nav = useNavigate();
  const [u, setU] = useUrlState({ win: '6h', type: '', q: '', page: '1', size: '50' });
  const [rows, setRows] = useState<AgentRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [qDraft, setQDraft] = useState(u.q);
  const [tick, setTick] = useState(0);
  const size = Math.min(200, Math.max(1, Number(u.size) || 50));
  const page = Math.max(1, Math.floor(Number(u.page) || 1));
  const type = TYPE_OPTS.some(([v]) => v === u.type) ? u.type : '';

  useEffect(() => { setQDraft(u.q); }, [u.q]);
  useEffect(() => {
    const t = setTimeout(() => {
      if (qDraft.trim() !== u.q) setU({ q: qDraft.trim(), page: '1' });
    }, 300);
    return () => clearTimeout(t);
  }, [qDraft, u.q, setU]);

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr('');
    agentsApi.list({ from: u.win, type: type || undefined, q: u.q || undefined, limit: 500, offset: 0 })
      .then(r => {
        if (!alive) return;
        setRows(r.agents ?? []); setTotal(r.total ?? 0);
      })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [u.win, type, u.q, tick]);

  const summary = useMemo(() => {
    const req = rows.reduce((n, r) => n + (r.requests ?? 0), 0);
    const errs = rows.reduce((n, r) => n + (r.errors ?? 0), 0);
    const tokens = rows.reduce((n, r) => n + (r.tokens ?? 0), 0);
    const sessions = rows.reduce((n, r) => n + (r.sessions ?? 0), 0);
    return {
      req, errs, tokens, sessions,
      active: rows.filter(r => r.active).length,
      errorRate: req > 0 ? errs / req * 100 : 0,
    };
  }, [rows]);

  const pg = paginate(total, size, page);
  const shown = rows.slice(pg.offset, pg.offset + size);

  // 数据变少/深链页码超出末页时退到末页，避免停在空页（与 LLM 应用页同一口径）。
  useEffect(() => {
    if (!loading && page > pg.totalPages) {
      setU({ page: pg.totalPages > 1 ? String(pg.totalPages) : '1' });
    }
  }, [loading, page, pg.totalPages, setU]);

  const content = (
    <>
      {!embedded && <TitleRow title="智能体运行"
        actions={<span className="dim" style={{ fontSize: 12 }}>{total} 个智能体{type ? ` · ${agentTypeLabel(type)}` : ''}</span>} />}
      <div className="queryrow">
        <div className="seg" role="group" aria-label="智能体类型">
          {TYPE_OPTS.map(([v, l]) => (
            <button key={v} className={type === v ? 'on' : ''} aria-pressed={type === v}
              onClick={() => setU({ type: v, page: '1' })}>{l}</button>
          ))}
        </div>
        <input className="input" style={{ maxWidth: 240 }} value={qDraft} onChange={e => setQDraft(e.target.value)}
          placeholder="搜索智能体 / 应用…" aria-label="搜索智能体" />
        {(u.q || type) && <button className="btn btn-ghost" onClick={() => { setQDraft(''); setU({ q: '', type: '', page: '1' }); }}>清除筛选</button>}
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <div className="kpis kpis-6" style={{ marginBottom: 10 }}>
          <Kpi label="智能体数" value={String(total)} foot={`${u.win} 窗口${u.q ? ` · 搜索「${u.q}」` : ''}`} />
          <Kpi label="活跃智能体" value={String(summary.active)} foot="最近 1 小时内有过调用" />
          <Kpi label="调用" value={nf(summary.req)} foot="按链路请求统计" />
          <Kpi label="错误率" value={pct(summary.errorRate, 1)} tone={summary.errorRate > 10 ? 'bad' : summary.errorRate > 3 ? 'warn' : 'neutral'} foot={`${nf(summary.errs)} 个错误`} />
          <Kpi label="Token" value={nf(summary.tokens)} foot="输入 + 输出" />
          <Kpi label="会话" value={nf(summary.sessions)} foot="按 session id 聚合" />
        </div>
        <Card title="智能体运行" sub={`真实执行单元 · ${u.win} · 按请求降序 · 第 ${pg.page}/${pg.totalPages} 页`}
          right={<button className="btn btn-ghost" onClick={() => setTick(t => t + 1)}>刷新</button>}>
          {err ? <ErrorState msg={err} onRetry={() => setTick(t => t + 1)} />
            : loading ? <SkeletonRows n={6} />
              : rows.length === 0 ? (
                <Empty main={u.q || type ? '没有匹配的智能体' : '当前窗口没有智能体'}
                  why={u.q || type ? '换一个类型或关键词，或清除筛选' : '接入带 gen_ai.agent.name / agent.name / lc_agent_name 的链路后会自动出现'}
                  action={(u.q || type) ? <button className="btn" onClick={() => { setQDraft(''); setU({ q: '', type: '', page: '1' }); }}>清除筛选</button> : undefined} />
              ) : (
                <>
                  <Table<AgentRow> dense
                    onRow={r => nav('/traces?panel=table&filter=' + encodeURIComponent(`kind:llm agent:${r.name}`))}
                    cols={[
                      { key: 'name', label: '智能体', render: r => {
                        const modes = appModeLabel(r.app_mode);
                        const meta = [
                          r.namespace ? namespaceName(r.namespace) : '',
                          r.type ? agentTypeLabel(r.type) : '',
                          modes ? `应用模式 ${modes}` : '',
                        ].filter(Boolean);
                        const tip = [
                          r.app ? `应用：${r.app}` : '',
                          r.namespace ? `命名空间：${namespaceName(r.namespace)}` : '',
                          r.type ? `类型：${agentTypeLabel(r.type)}` : '',
                          modes ? `应用模式：${modes}` : '',
                        ].filter(Boolean).join(' · ');
                        return (
                          <div className="entity-cell" title={tip || undefined}>
                            <EntityMark name={r.name} kind="agent" />
                            <div className="entity-copy">
                              <span className="entity-name mono" title={r.name}>
                                {r.active && <span className="entity-dot" title="最近 1 小时内有调用" aria-label="最近 1 小时活跃" />}
                                {r.name}
                              </span>
                              <span className="entity-sub">
                                {r.app ? (
                                  <>应用 <button type="button" className="entity-link mono"
                                    title={`查看应用 ${r.app}`}
                                    onClick={e => { e.stopPropagation(); nav('/llm/apps?q=' + encodeURIComponent(r.app)); }}>{r.app}</button></>
                                ) : '未归属应用'}
                                {meta.length > 0 && <> · {meta.join(' · ')}</>}
                              </span>
                            </div>
                          </div>
                        );
                      } },
                      { key: 'requests', label: '调用', right: true, render: r => nf(r.requests) },
                      { key: 'success_rate', label: '成功率', right: true, render: r => <Pill state={r.success_rate >= 95 ? 'ok' : r.success_rate >= 80 ? 'warn' : 'bad'}>{pct(r.success_rate, 1)}</Pill> },
                      { key: 'avg_ms', label: '平均耗时', right: true, render: r => ms(r.avg_ms) },
                      { key: 'p95_ms', label: 'p95', right: true, render: r => ms(r.p95_ms) },
                      { key: 'sessions', label: '会话', right: true, render: r => nf(r.sessions) },
                      { key: 'tokens', label: 'Token', right: true, render: r => nf(r.tokens) },
                      { key: 'last_seen_ms', label: '最近活跃', render: r => <span title={fullTime(r.last_seen_ms)}>{relTime(r.last_seen_ms)}</span> },
                    ]}
                    rows={shown} />
                  <div style={{ borderTop: '1px solid var(--line)' }}>
                    <PaginationBar testId="agents-pager" total={total} page={page} pageSize={size} loading={loading}
                      onPageChange={n => setU({ page: n > 1 ? String(n) : '1' })}
                      onPageSizeChange={n => setU({ size: String(n), page: '1' })} />
                  </div>
                </>
              )}
        </Card>
      </div>
    </>
  );

  return embedded ? content : <PageWrap>{content}</PageWrap>;
}
