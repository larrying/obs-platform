// 服务列表（/apps）：对齐 SigNoz 的 Services 列表，末尾保留融合体独有的 LLM 调用/成本列。
//
// 版式取舍（docs/design-system.md §4）：本页**不放 KPI 卡**——行内已经有请求数/错误率/P95，
// 大卡只会把「一屏 30 行」压到 20 行。顶部只留三件事：搜索、排序、类型切换。
// 时间范围与 system/env 由顶栏负责，页内不再给第二个入口。
//
// 数字口径：请求数/错误率/P95/成本来自 /breakdown?scope=trace（请求级，不被子 span 稀释），
// LLM 调用来自 /analytics?group_by=service,model，依赖数来自 /servicemap，最后出现来自
// /traces?service=<name>&limit=1。没有任何一处是本地编造的数。
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { errText, useAutoRefresh, useGlobalWin, useUrlState } from '../hooks';
import { agentApi, type AMap, type Row } from '../data/agentApi';
import { Empty, ErrorState, Input, Select, SkeletonRows, TitleRow, nf } from '../ui';
import { ServiceTable, type ServiceSort } from '../components/services/ServiceTable';
import { ServiceDrawer, type ServiceQuickTarget } from '../components/services/ServiceDrawer';
import { buildServiceRows, collectLlmCalls, type ServiceRowView } from '../components/services/serviceRows';
import { useServiceLastSeen } from '../components/services/useServiceLastSeen';

/** 后端与页面共同的列表上限：超过就不显示，并在卡片副标题里说清楚「已截断」。 */
const ROW_CAP = 200;

const TYPE_OPTIONS: [string, string][] = [['all', '全部'], ['llm', 'LLM 应用'], ['standard', '标准服务']];
const SORT_OPTIONS: [string, string][] = [
  ['count', '请求数'],
  ['errRate', '错误率'],
  ['p95', 'P95'],
  ['deps', '依赖数'],
  ['lastSeen', '最后出现'],
  ['llmCalls', 'LLM 调用'],
  ['name', '服务名'],
];

export default function Apps() {
  const nav = useNavigate();
  const [win] = useGlobalWin('6h');
  const [u, setU] = useUrlState({ type: 'all', q: '', sort: 'count', dir: 'desc', activeId: '' });
  const type = u.type === 'llm' || u.type === 'standard' ? u.type : 'all';
  const sort: ServiceSort = { key: u.sort || 'count', dir: u.dir === 'asc' ? 'asc' : 'desc' };

  const [rows, setRows] = useState<Row[]>([]);
  const [map, setMap] = useState<AMap | null>(null);
  const [llmServices, setLlmServices] = useState<Set<string>>(new Set());
  const [llmAgg, setLlmAgg] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const tick = useAutoRefresh(15_000);
  // 错误块里的「重试」必须真的重发请求：只清 err 的话 effect 依赖没变，按钮点了没反应
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    agentApi.breakdown(win, 'service', { scope: 'trace' })
      .then(r => { if (alive) { setRows((r.rows ?? []).slice(0, ROW_CAP)); setErr(''); } })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    agentApi.serviceMap(win).then(m => { if (alive) setMap(m); }).catch(() => {});
    // 分类以落库的 service.type 为准（与时间窗无关），缺失时用「本窗口是否调过模型」兜底
    Promise.all([
      agentApi.serviceTypes().catch(() => ({ services: [] as { name: string; type: string }[] })),
      agentApi.analytics(win, 'service,model').catch(() => ({ rows: [] as Row[] })),
    ]).then(([types, an]) => {
      if (!alive) return;
      const set = new Set<string>();
      for (const t of types.services ?? []) if (t.type === 'llm') set.add(t.name);
      const agg = an.rows ?? [];
      for (const row of agg) {
        const [svc, model] = String(row.key).split(' · ');
        if (!svc || !model || model === '(unknown)' || model === '(none)') continue;
        set.add(svc);
      }
      setLlmServices(set);
      setLlmAgg(agg);
    });
    return () => { alive = false; };
  }, [win, tick, retry]);

  // 自检/压测的一次性服务会把列表冲垮：按既有口径直接排除，并在卡片副标题里说明
  const baseRows = useMemo(() => rows.filter(r => !/^selftest-/.test(r.key)), [rows]);
  const llm = useMemo(() => collectLlmCalls(llmAgg), [llmAgg]);
  // 最后出现按「全部服务」取一次：切类型/搜索不该把这一列重新查一遍
  const lastSeen = useServiceLastSeen(win, useMemo(() => baseRows.map(r => r.key), [baseRows]));

  const allViews = useMemo(() => buildServiceRows({
    rows: baseRows,
    llmServices,
    llmCalls: llm.calls,
    llmModels: llm.models,
    map,
    lastSeen,
  }), [baseRows, llmServices, llm, map, lastSeen]);

  const q = u.q.trim().toLowerCase();
  const views = allViews.filter(v => (type === 'all' || (type === 'llm' ? v.isLlm : !v.isLlm)) && (!q || v.name.toLowerCase().includes(q)));

  const open = (v: ServiceRowView) => setU({ activeId: v.name });
  const openDetail = (v: ServiceRowView) => nav('/apps/' + encodeURIComponent(v.name) + (v.isLlm ? '?type=llm' : '?type=standard'));
  const openLlmApps = (v: ServiceRowView) => nav('/llm/apps?service=' + encodeURIComponent(v.name));
  const quick = (target: ServiceQuickTarget) => {
    const name = u.activeId;
    setU({ activeId: '' });
    if (target === 'deps') nav('/topology');
    else nav('/apps/' + encodeURIComponent(name) + '?tab=' + target);
  };
  // 深链 ?activeId= 直接开抽屉：抽屉里的行取自全部服务，不受当前搜索/类型过滤影响
  const active = u.activeId ? allViews.find(v => v.name === u.activeId) ?? null : null;

  const setSort = (s: ServiceSort) => setU({ sort: s.key, dir: s.dir });

  return (
    <div className="page sg-page">
      <TitleRow
        title={<span className="sg-title">服务</span>}
        actions={<span className="sg-sub">
          {views.length} / {allViews.length} 个服务{rows.length >= ROW_CAP ? `（已截断为前 ${ROW_CAP} 个）` : ''}
        </span>}
      />
      <div className="queryrow sg-toolbar">
        <span style={{ width: 320, flex: '0 0 320px' }} data-testid="service-search-wrap">
          <Input value={u.q} onChange={v => setU({ q: v })} placeholder="搜索服务名" />
        </span>
        <span className="row" style={{ gap: 4 }}>
          <span className="sg-sub" style={{ whiteSpace: 'nowrap' }}>排序</span>
          <Select value={sort.key} onChange={v => setU({ sort: v })} options={SORT_OPTIONS} />
          <button className="sg-btn" onClick={() => setU({ dir: sort.dir === 'desc' ? 'asc' : 'desc' })}
            title={sort.dir === 'desc' ? '当前降序，点按改为升序' : '当前升序，点按改为降序'} data-testid="service-sort-dir">
            {sort.dir === 'desc' ? '降序 ↓' : '升序 ↑'}
          </button>
        </span>
        <span className="spacer" />
        <span className="row" style={{ gap: 4 }} role="group" aria-label="服务类型">
          {TYPE_OPTIONS.map(([k, label]) => (
            <button
              key={k}
              className={'sg-chip' + (type === k ? ' on' : '')}
              aria-pressed={type === k}
              data-testid={`service-type-${k}`}
              onClick={() => setU({ type: k })}
            >{label}<span className="sg-sub" style={{ marginLeft: 2 }}>{nf(countOf(allViews, k))}</span></button>
          ))}
        </span>
      </div>

      <div className="pad fill" style={{ overflow: 'auto' }}>
        <div className="sg-panel-h" style={{ marginBottom: 0 }}>
          <span className="sg-sub">
            {win} · 按请求统计（trace 级，不被子 span 稀释）· 已隐藏自检流量（selftest-*）
          </span>
        </div>
        <div>
          {/* 失败时保留上一次成功的结果：错误块就地插在表格上方，而不是把列表一起清空 */}
          {err && <ErrorState msg={err} onRetry={() => setRetry(r => r + 1)} />}
          {loading && views.length === 0 ? <SkeletonRows n={6} />
            : views.length === 0 ? (err ? null : (
              <Empty
                main={q ? `没有匹配「${u.q.trim()}」的服务` : type === 'standard' ? '当前窗口没有标准服务' : type === 'llm' ? '当前窗口没有 LLM 应用' : '没有服务'}
                why={q
                  ? '清空搜索条件，或换个时间范围再看。'
                  : type === 'standard'
                    ? '本环境目前接入的都是 LLM 应用（OTel gen_ai）。标准服务接入普通 OTel / OpenTelemetry SDK 后会自动出现在这里。'
                    : '自检流量（selftest-*）不计入服务列表；换一个时间范围，或先确认服务是否在上报。'}
                action={
                  <span className="row" style={{ gap: 8 }}>
                    {q && <button className="btn btn-primary" onClick={() => setU({ q: '' })}>清空搜索</button>}
                    {type !== 'all' && <button className="btn" onClick={() => setU({ type: 'all' })}>看全部服务</button>}
                    <button className="btn" onClick={() => nav('/datasources')}>看接入与数据源</button>
                  </span>
                }
              />
            )) : (
              <ServiceTable
                rows={views}
                sort={sort}
                onSort={setSort}
                onOpen={open}
                onOpenDetail={openDetail}
                onOpenLlmApps={openLlmApps}
                win={win}
              />
            )}
        </div>
      </div>

      {active && <ServiceDrawer view={active} win={win} onClose={() => setU({ activeId: '' })} onQuick={quick} />}


    </div>
  );
}

function countOf(views: ServiceRowView[], type: string): number {
  if (type === 'llm') return views.filter(v => v.isLlm).length;
  if (type === 'standard') return views.filter(v => !v.isLlm).length;
  return views.length;
}
