// 服务列表（/apm/services）：对齐 SigNoz 的 Services 列表，末尾保留融合体独有的 LLM 调用/成本列。
// 服务端负责筛选/类型/排序/分页；前端只负责 URL 状态与展示。
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { errText, useAutoRefresh, useGlobalWin, useUrlState } from '../hooks';
import { agentApi, type AMap, type Row } from '../data/agentApi';
import { Empty, ErrorState, Input, Select, SkeletonRows, TitleRow, nf } from '../ui';
import { ServiceTable, type ServiceSort } from '../components/services/ServiceTable';
import { buildServiceRows, collectLlmCalls, type ServiceRowView } from '../components/services/serviceRows';
import { useServiceLastSeen } from '../components/services/useServiceLastSeen';

const TYPE_OPTIONS: [string, string][] = [['all', '全部'], ['llm', 'LLM 服务'], ['standard', '标准服务']];
const SORT_OPTIONS: [string, string][] = [
  ['count', '请求数'],
  ['errRate', '错误率'],
  ['p95', 'P95'],
  ['llmCalls', 'Token'],
  ['name', '服务名'],
];
const SIZE = 50;

function apiSort(key: string): string {
  switch (key) {
    case 'count': return 'requests';
    case 'errRate': return 'error_rate';
    case 'p95': return 'p95';
    case 'llmCalls': return 'tokens';
    case 'name': return 'name';
    default: return 'requests';
  }
}

export default function ApmServicesPage() {
  const nav = useNavigate();
  const [win] = useGlobalWin('6h');
  const [u, setU] = useUrlState({ type: 'all', q: '', sort: 'count', dir: 'desc', page: '1' });
  const type = u.type === 'llm' || u.type === 'standard' ? u.type : 'all';
  const sort: ServiceSort = { key: u.sort || 'count', dir: u.dir === 'asc' ? 'asc' : 'desc' };
  const page = Math.max(1, Number(u.page) || 1);

  const [items, setItems] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [map, setMap] = useState<AMap | null>(null);
  const [llmAgg, setLlmAgg] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const tick = useAutoRefresh(15_000);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    agentApi.services(win, undefined, {
      limit: SIZE, offset: (page - 1) * SIZE,
      q: u.q.trim() || undefined,
      type: type === 'all' ? undefined : type,
      sort: apiSort(sort.key), dir: sort.dir,
    }).then(r => {
      if (!alive) return;
      const svcs = r.items ?? r.services ?? [];
      setItems(svcs.map(s => ({
        key: s.service, count: s.requests, errors: s.errors, p95: s.p95,
        tokens: s.tokens, cost_usd: s.cost_usd, llm_services: (s.models ?? []),
      } as unknown as Row)));
      setTotal(r.total ?? svcs.length);
      setErr('');
    }).catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    agentApi.serviceMap(win).then(m => { if (alive) setMap(m); }).catch(() => {});
    agentApi.analytics(win, 'service,model').then(a => { if (alive) setLlmAgg(a.rows ?? []); }).catch(() => {});
    return () => { alive = false; };
  }, [win, tick, retry, page, type, u.q, sort.key, sort.dir]);

  const baseRows = useMemo(() => items.filter(r => !/^selftest-/.test(r.key)), [items]);
  const llm = useMemo(() => collectLlmCalls(llmAgg), [llmAgg]);
  const llmServices = useMemo(() => {
    const set = new Set<string>();
    for (const r of baseRows) {
      if ((r as unknown as { llm_services?: string[] }).llm_services?.length || (r.tokens ?? 0) > 0) set.add(r.key);
    }
    for (const r of llmAgg) { const [svc] = String(r.key).split(' · '); if (svc) set.add(svc); }
    return set;
  }, [baseRows, llmAgg]);
  const lastSeen = useServiceLastSeen(win, useMemo(() => baseRows.map(r => r.key), [baseRows]));
  const views = useMemo(() => buildServiceRows({
    rows: baseRows, llmServices, llmCalls: llm.calls, llmModels: llm.models, map, lastSeen,
  }), [baseRows, llmServices, llm, map, lastSeen]);

  const totalPages = Math.max(1, Math.ceil(total / SIZE));
  const openDetail = (v: ServiceRowView) => nav('/apm/services/' + encodeURIComponent(v.name));
  const openLlmApps = (v: ServiceRowView) => nav('/llm/apps?service=' + encodeURIComponent(v.name));
  const setSort = (s: ServiceSort) => setU({ sort: s.key, dir: s.dir, page: '1' });

  return (
    <div className="page sg-page" data-testid="apm-services-page">
      <TitleRow
        title={<span className="sg-title">服务</span>}
        actions={<span className="sg-sub">{total} 个服务 · 第 {page} / {totalPages} 页</span>}
      />
      <div className="queryrow sg-toolbar">
        <span style={{ width: 320, flex: '0 0 320px' }} data-testid="service-search-wrap">
          <Input value={u.q} onChange={v => setU({ q: v, page: '1' })} placeholder="搜索服务名" />
        </span>
        <span className="row" style={{ gap: 4 }}>
          <span className="sg-sub" style={{ whiteSpace: 'nowrap' }}>排序</span>
          <Select value={sort.key} onChange={v => setU({ sort: v, page: '1' })} options={SORT_OPTIONS} />
          <button className="sg-btn" onClick={() => setU({ dir: sort.dir === 'desc' ? 'asc' : 'desc', page: '1' })}
            title={sort.dir === 'desc' ? '当前降序，点按改为升序' : '当前升序，点按改为降序'} data-testid="service-sort-dir">
            {sort.dir === 'desc' ? '降序 ↓' : '升序 ↑'}
          </button>
        </span>
        <span className="spacer" />
        <span className="row" style={{ gap: 4 }} role="group" aria-label="服务类型">
          {TYPE_OPTIONS.map(([k, label]) => (
            <button key={k} className={'sg-chip' + (type === k ? ' on' : '')}
              aria-pressed={type === k} data-testid={`service-type-${k}`}
              onClick={() => setU({ type: k, page: '1' })}>
              {label}{k === 'all' ? <span className="sg-sub" style={{ marginLeft: 2 }}>{nf(total)}</span> : null}
            </button>
          ))}
        </span>
      </div>

      <div className="pad fill" style={{ overflow: 'auto' }}>
        <div className="sg-panel-h" style={{ marginBottom: 0 }}>
          <span className="sg-sub">{win} · 按请求统计（trace 级，不被子 span 稀释）· 已隐藏自检流量（selftest-*）</span>
        </div>
        <div>
          {err && <ErrorState msg={err} onRetry={() => setRetry(r => r + 1)} />}
          {loading && views.length === 0 ? <SkeletonRows n={6} />
            : views.length === 0 ? (err ? null : (
              <Empty
                main={u.q.trim() ? `没有匹配「${u.q.trim()}」的服务` : type === 'standard' ? '当前窗口没有标准服务' : type === 'llm' ? '当前窗口没有 LLM 服务' : '没有服务'}
                why={u.q.trim() ? '清空搜索条件，或换个时间范围再看。'
                  : type === 'standard' ? '当前实例接入的都是 LLM 服务（OTel gen_ai）。标准服务接入普通 OTel / OpenTelemetry SDK 后会自动出现在这里。'
                    : '自检流量（selftest-*）不计入服务列表；换一个时间范围，或先确认服务是否在上报。'}
                action={<span className="row" style={{ gap: 8 }}>
                  {u.q.trim() && <button className="btn btn-primary" onClick={() => setU({ q: '', page: '1' })}>清空搜索</button>}
                  {type !== 'all' && <button className="btn" onClick={() => setU({ type: 'all', page: '1' })}>看全部服务</button>}
                  <button className="btn" onClick={() => nav('/datasources')}>看接入与数据源</button>
                </span>}
              />
            )) : (
              <ServiceTable rows={views} sort={sort} onSort={setSort}
                onOpen={openDetail} onOpenDetail={openDetail} onOpenLlmApps={openLlmApps} win={win} />
            )}
        </div>
        {totalPages > 1 ? (
          <div className="row" style={{ gap: 8, padding: '10px 0' }} data-testid="services-pager">
            <button type="button" className="btn" disabled={page <= 1} onClick={() => setU({ page: String(page - 1) })}>上一页</button>
            <span className="sg-sub">第 {page} / {totalPages} 页</span>
            <button type="button" className="btn" disabled={page >= totalPages} onClick={() => setU({ page: String(page + 1) })}>下一页</button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
