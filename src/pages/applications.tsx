// LLM 应用清单（Datadog 的 ml_app 维度）：只回答“有哪些应用、各自量级与质量”，
// 排障/成本/评估各自回对应页面（与 Datadog 的分法一致）。
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { agentApi, type AApplication } from '../data/agentApi';
import { namespaceName, useNamespaces } from '../data/namespaces';
import { errText, useUrlState, useGlobalWin } from '../hooks';
import { Card, Empty, ErrorState, Kpi, NextSteps, PageWrap, Pill, SkeletonRows, Table, TitleRow, ms, nf, pct, usd } from '../ui';
import PaginationBar, { DEFAULT_PAGE_SIZE, paginate } from '../components/PaginationBar';
import { EntityMark } from '../components/EntityMark';
import { appModeLabel } from '../lib/appMode';

export default function Applications({ embedded = false }: { embedded?: boolean } = {}) {
  useNamespaces(); // 订阅命名空间注册表：加载完成后把 id 渲染成中文名
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const sysParam = sp.get('namespace') ?? '';
  const appParam = sp.get('app') ?? '';
  const [gwin] = useGlobalWin('6h');
  // page 是 1-based 页码（默认第 1 页不写 URL）；size 默认 50（与 Langfuse Traces 默认页大小一致）
  const [u, setU] = useUrlState({ win: gwin, service: '', q: '', page: '1', size: String(DEFAULT_PAGE_SIZE), sort: 'requests', dir: 'desc' });
  const win = u.win;
  const sortKey = ['requests', 'error_rate', 'p95', 'tokens', 'cost_usd'].includes(u.sort) ? u.sort : 'requests';
  const dir: 'asc' | 'desc' = u.dir === 'asc' ? 'asc' : 'desc';
  const sortLabel: Record<string, string> = { requests: '调用', error_rate: '错误率', p95: 'p95', tokens: 'Token', cost_usd: '成本' };
  const rawSize = Math.min(500, Math.max(1, Math.floor(Number(u.size) || DEFAULT_PAGE_SIZE)));
  const rawPage = Math.max(1, Math.floor(Number(u.page) || 1));
  const offset = (rawPage - 1) * rawSize;
  const [rows, setRows] = useState<AApplication[]>([]);
  const [total, setTotal] = useState(0);
  const [summary, setSummary] = useState({
    requests: 0, tokens_in: 0, tokens_out: 0, tokens: 0, cost_usd: 0, evals: 0, eval_passed: 0, eval_pass_rate: 0,
  });
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const filterQ = u.q || appParam;
  const [qDraft, setQDraft] = useState(filterQ);

  useEffect(() => {
    if (!appParam) return;
    setSp(prev => {
      const next = new URLSearchParams(prev);
      next.delete('app');
      if (!next.get('q')) next.set('q', appParam);
      next.delete('page');
      return next;
    }, { replace: true });
  }, [appParam, setSp]);

  useEffect(() => { setQDraft(filterQ); }, [filterQ]);
  useEffect(() => {
    const t = setTimeout(() => {
      const q = qDraft.trim();
      if (q !== filterQ) setU({ q, page: '' });
    }, 300);
    return () => clearTimeout(t);
  }, [qDraft, filterQ, setU]);

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr('');
    // 过滤全部交给后端：service 只影响当前服务；llm=1 在分页前筛掉没有模型/token 的普通服务，
    // total 与 summary 都是同一筛选口径，翻页和 KPI 不会跳。
    agentApi.applications(win, sysParam || undefined, {
      limit: rawSize,
      offset: offset || undefined,
      service: u.service || undefined,
      q: filterQ || undefined,
      llm: true,
      sort: sortKey,
      dir,
    })
      .then(r => {
        if (!alive) return;
        const list = r.applications ?? [];
        setRows(list);
        const t = typeof r.total === 'number' ? r.total : list.length;
        setTotal(t);
        if (r.summary) setSummary(r.summary);
        else {
          const sum = list.reduce((acc, a) => {
            acc.requests += a.requests; acc.tokens += a.tokens; acc.cost_usd += a.cost_usd;
            acc.evals += a.evals; acc.eval_passed += a.eval_passed;
            return acc;
          }, { requests: 0, tokens_in: 0, tokens_out: 0, tokens: 0, cost_usd: 0, evals: 0, eval_passed: 0, eval_pass_rate: 0 });
          sum.eval_pass_rate = sum.evals > 0 ? sum.eval_passed / sum.evals * 100 : 0;
          setSummary(sum);
        }
      })
      .catch(e => alive && setErr(errText(e)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win, tick, sysParam, u.service, filterQ, rawSize, offset, sortKey, dir]);

  // 筛选/窗口/服务变化时回到第 1 页（初始深链 ?page=N 保留，只在变化时重置）
  const resetKey = `${win}|${sysParam}|${u.service}|${filterQ}|${sortKey}|${dir}`;
  const prevReset = useRef(resetKey);
  useEffect(() => {
    if (prevReset.current !== resetKey) {
      prevReset.current = resetKey;
      if (rawPage > 1) setU({ page: '' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  // 数据变少/删除后末页超出总数：退到最后一页（Langfuse 的末页回退），避免显示空页
  const pg = paginate(total, rawSize, rawPage);
  useEffect(() => {
    if (!loading && rawPage > pg.totalPages) {
      setU({ page: pg.totalPages > 1 ? String(pg.totalPages) : '' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, rawPage, pg.totalPages]);

  const withEvals = summary.evals > 0;
  const passRate = withEvals ? summary.eval_pass_rate : null;
  const hasFilter = !!(filterQ || u.service);
  const clearFilters = () => {
    setQDraft('');
    setU({ q: '', service: '', page: '' });
    if (appParam) {
      setSp(prev => {
        const next = new URLSearchParams(prev);
        next.delete('app');
        return next;
      }, { replace: true });
    }
  };

  const content = (
    <>
      {!embedded && <TitleRow title="LLM 应用"
        actions={<span className="dim" style={{ fontSize: 12 }}>{total} 个应用{u.service ? ` · 服务 ${u.service}` : ''}</span>} />
      }
      <div className="queryrow">
        <input className="input" style={{ maxWidth: 300 }} value={qDraft} data-testid="apps-search"
          onChange={e => setQDraft(e.target.value)} placeholder="搜索应用 / 服务 / 模型…" aria-label="搜索 LLM 应用" />
        {u.service && (
          <Pill state="plain">服务：{u.service}</Pill>
        )}
        {hasFilter && <button className="btn btn-ghost" onClick={clearFilters}>清除筛选</button>}
        <span className="spacer" />
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {err && <Card title="加载失败"><ErrorState msg={err} onRetry={() => setTick(t => t + 1)} /></Card>}
        <div className="kpis kpis-5" style={{ marginBottom: 10 }}>
          <Kpi label="应用数" value={String(total)} foot={`${win} 窗口${u.service ? ` · ${u.service}` : ''}`} />
          <Kpi label="调用" value={nf(summary.requests)} foot="按链路请求统计" />
          <Kpi label="Token" value={nf(summary.tokens)} foot="输入 + 输出" />
          <Kpi label="成本" value={usd(summary.cost_usd)} foot="按模型价目估算" />
          <Kpi label="评估通过率" value={passRate == null ? '—' : pct(passRate)} foot={passRate == null ? '窗口内无评分' : `窗口内 ${nf(summary.evals)} 条评分`} />
        </div>

        <Card title="应用清单" sub={`业务应用 · ${win} · 未上报应用字段时按服务归并 · 按${sortLabel[sortKey]}${dir === 'asc' ? '升序' : '降序'}${filterQ ? ` · 搜索「${filterQ}」` : ''}${u.service ? ` · 服务 ${u.service}` : ''} · 第 ${pg.page} / ${pg.totalPages} 页`}>
          {loading ? <SkeletonRows n={6} /> : rows.length === 0 ? (
            <Empty main={hasFilter ? '没有匹配的 LLM 应用' : '当前窗口没有 LLM 应用'}
              why={filterQ ? `没有应用、服务或模型包含「${filterQ}」` : u.service ? '这个服务只产生了普通链路（没有 gen_ai / ml_app 属性）' : '接入 OTel 应用属性（ml_app / gen_ai.app.name）或 Dify metadata.app_name 后会自动出现；Langfuse 未上报应用时按 service 归并'}
              action={<div className="row" style={{ gap: 8, justifyContent: 'center' }}>
                {hasFilter && <button className="btn" onClick={clearFilters}>清除筛选</button>}
                <button className="lnk" onClick={() => nav('/datasources')}>看接入指引<span className="nx-ar">→</span></button>
              </div>} />
          ) : (
            <div className="apps-table-wrap">
            <Table<AApplication>
              widths={{ namespace: '8%', app: '27%', requests: '6%', error_rate: '7%', p95: '5%', tokens: '5%', cost_usd: '8%', eval_pass_rate: '9%', models: '12%', act: '13%' }}
              sort={{ key: sortKey, dir }}
              onSort={s => setU({ sort: s.key, dir: s.dir, page: '' })}
              // LLM 链路 = 统一链路页 + filter（app: 就是 ml_app，chips 里能显示、能改）
              onRow={r => nav('/traces?panel=table&filter=' + encodeURIComponent(`kind:llm app:${r.app}`))}
              cols={[
                { key: 'namespace', label: '命名空间', render: r => <span className="dim" title={namespaceName(r.namespace)}>{namespaceName(r.namespace)}</span> },
                { key: 'app', label: '应用', render: r => {
                  const services = r.services ?? [];
                  const modes = (r.app_modes ?? []).map(appModeLabel).filter(Boolean);
                  const tip = [
                    services.length ? `服务：${services.join(', ')}` : '',
                    modes.length ? `应用模式：${modes.join(' / ')}` : '',
                  ].filter(Boolean).join(' · ');
                  return (
                    <div className="entity-cell">
                      <EntityMark name={r.app} />
                      <div className="entity-copy">
                        <span className="entity-name mono" title={r.app}>{r.app}</span>
                        <span className="entity-sub" title={tip || undefined}>
                          {services.length ? `服务 ${services.slice(0, 2).join(', ')}` : '未绑定服务'}
                          {modes.length > 0 && <> · 应用模式 {modes.join(' / ')}</>}
                          {!!r.agent_count && <> · <button type="button" className="entity-link"
                            title={`查看 ${r.app} 的智能体运行`}
                            onClick={e => { e.stopPropagation(); nav('/llm/agents?q=' + encodeURIComponent(r.app)); }}>智能体 {r.agent_count}</button></>}
                        </span>
                      </div>
                    </div>
                  );
                } },
                { key: 'requests', label: '调用', right: true, sortable: true, render: r => nf(r.requests) },
                { key: 'error_rate', label: '错误率', right: true, sortable: true, render: r => (
                  <span style={{ color: r.error_rate > 10 ? 'var(--bad)' : r.error_rate > 3 ? 'var(--warn-ink)' : undefined, fontWeight: r.error_rate > 3 ? 600 : undefined }}>{pct(r.error_rate, 2)}</span>
                ) },
                { key: 'p95', label: 'p95', right: true, sortable: true, render: r => ms(r.p95) },
                { key: 'tokens', label: 'Token', right: true, sortable: true, render: r => nf(r.tokens) },
                { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => usd(r.cost_usd) },
                { key: 'eval_pass_rate', label: '评估通过率', right: true, render: r => (r.evals > 0
                  ? <Pill state={r.eval_pass_rate >= 90 ? 'ok' : r.eval_pass_rate >= 70 ? 'warn' : 'bad'}>{pct(r.eval_pass_rate, 0)}</Pill>
                  : <span className="dim">未评估</span>) },
                { key: 'models', label: '模型', render: r => {
                  const models = r.models ?? [];
                  return models.length ? (
                    <span className="entity-tags" title={models.join(', ')}>
                      <span className="entity-chip mono">{models[0]}</span>
                      {models.length > 1 && <span className="entity-chip more">+{models.length - 1}</span>}
                    </span>
                  ) : <span className="dim">—</span>;
                } },
                { key: 'act', label: '查看', render: r => (
                  <span className="row apps-actions">
                    <button className="linkbtn" style={{ height: 22, fontSize: 11 }} onClick={e => { e.stopPropagation(); nav('/traces?panel=table&filter=' + encodeURIComponent(`kind:llm app:${r.app}`)); }}>链路</button>
                    <button className="linkbtn" style={{ height: 22, fontSize: 11 }} onClick={e => { e.stopPropagation(); nav('/cost?app=' + encodeURIComponent(r.app)); }}>成本</button>
                    <button className="linkbtn" style={{ height: 22, fontSize: 11 }} onClick={e => { e.stopPropagation(); nav('/quality?tab=scores&app=' + encodeURIComponent(r.app)); }}>评估</button>
                  </span>
                ) },
              ]}
              rows={rows} />
            </div>
          )}
          {total > 0 ? (
            <div className="border-t border-line">
              <PaginationBar
                total={total} page={rawPage} pageSize={rawSize} loading={loading}
                testId="apps-pager"
                onPageChange={p => setU({ page: p > 1 ? String(p) : '' })}
                onPageSizeChange={n => setU({ size: String(n), page: '' })}
              />
            </div>
          ) : null}
        </Card>
        <NextSteps items={[
          ['看全部 LLM 链路', () => nav('/llm/traces')],
          ['看成本构成', () => nav('/cost')],
          ['看评估通过率', () => nav('/quality?tab=evals')],
        ]} />
      </div>
    </>
  );
  return embedded ? content : <PageWrap>{content}</PageWrap>;
}
