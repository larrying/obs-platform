// 基础设施：主机 / 数据库 / 中间件三个页共用一个组件，按 kind 分流到不同端点。
//
// 数据全部来自公司已有的 Prometheus 协议采集（我们只查询、不接入）。本页没有任何示例数据：
// 行、图、标签、状态都原样来自 /api/v1/infra/*，接口没给就显示「—」，接口失败就报错并
// 保留上一次成功结果，503 明说「数据源未配置」。
//
// 版式与交互（docs/design-system.md §2/§4、docs/interaction-design.md P2/P3/P5）：
//   - dense 表格（--h-row-dense 32px）：名称 / 健康色 / 核心 3~5 个指标 / 状态；
//   - 不放 KPI 卡（KPI 只在概览页），行内指标就是 KPI；
//   - 点行 → 右侧抽屉（P3），URL ?activeId=，Esc 关闭，不跳页；
//   - 搜索与排序都在前端（实例数少），列头 title 写明「前端排序、不回源」；
//   - 四态：骨架（>800ms 才出现）/ 原地错误块（含 503 文案 + 重试）/ 空态（一个可执行动作）/ 正常。
//
// DOM 契约（主线据此写测试）：
//   infra-page、infra-kind-<host|db|middleware>、infra-search、infra-error、infra-empty、
//   infra-skeleton、infra-row-<name>、infra-detail、infra-close、infra-source-badge。
import { useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Badge } from '@obs/ui';
import { useGlobalWin, useUrlState } from '../hooks';
import { NextSteps, TimeRange, TitleRow, winLabel, winToRange } from '../ui';
import { INFRA_PATH, type InfraKind } from '../components/infra/infraApi';
import { DEFAULT_SORT, InfraTable, filterRows, sortRows, type InfraSort } from '../components/infra/InfraTable';
import { InfraDrawer } from '../components/infra/InfraDrawer';
import { InfraEmpty, InfraError, InfraSkeleton } from '../components/infra/InfraStates';
import { KIND_LABEL } from '../components/infra/format';
import { useInfraList } from '../components/infra/useInfra';

/** 每类资源的采集器：空态与卡片副标题里要说清「该看谁在抓」，而不是只给一句「没有数据」。 */
const SCRAPE: Record<InfraKind, string> = {
  host: 'node_exporter',
  db: 'mysqld_exporter / redis_exporter',
  middleware: 'kafka_exporter / nginx_exporter',
};

export default function InfraPage({ kind }: { kind: InfraKind }) {
  const nav = useNavigate();
  const { name: routeName } = useParams();
  const [win, setWin] = useGlobalWin('6h');
  const [u, setU] = useUrlState({ q: '', sort: '', dir: '', activeId: '' });
  // 刷新时重新取「现在」：时间窗锚点不刷新会一直停在首次渲染的时刻（6h 窗口越看越旧）。
  const [rangeTick, setRangeTick] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const range = useMemo(() => winToRange(win), [win, rangeTick]);

  const list = useInfraList(kind, range);
  const rows = list.data?.rows ?? [];
  const sort: InfraSort = {
    key: u.sort || DEFAULT_SORT[kind].key,
    dir: (u.dir || DEFAULT_SORT[kind].dir) === 'asc' ? 'asc' : 'desc',
  };
  const visible = sortRows(filterRows(rows, u.q), sort);

  // 深链两代都认：?activeId=（本页契约）与 /hosts/<name>（既有路由，主线仍可能在用）。
  const activeName = kind === 'host' && !u.activeId ? (routeName ?? '') : u.activeId;
  const activeRow = activeName ? rows.find(r => r.name === activeName) ?? null : null;
  const openDetail = (name: string) => setU({ activeId: name });
  const closeDetail = () => {
    if (u.activeId) setU({ activeId: '' });
    if (kind === 'host' && routeName) nav('/hosts');
  };

  const source = list.data?.source ?? '';
  const sourceText = source || (list.error?.status === 503 ? '未配置数据源' : '—');
  const sourceTitle = list.data
    ? `列表接口返回的数据源：${source || '（没有返回 source 字段）'}`
    : list.error
      ? `列表接口失败：HTTP ${list.error.status}（${list.error.message}）`
      : '正在检查数据源';

  const emptyAction = u.q.trim()
    ? { label: '清空搜索', run: () => setU({ q: '' }) }
    : { label: '扩大到过去 24 小时', run: () => setWin('24h') };

  const label = KIND_LABEL[kind];
  const total = list.data?.total ?? 0;
  const truncNote = list.data && total > rows.length ? ` · 接口共 ${total} 个，本次返回 ${rows.length} 个` : '';

  return (
    <div className="page" data-testid="infra-page">
      <TitleRow
        title={
          <span className="row" style={{ gap: 8 }}>
            {label}
            <Badge variant={list.error?.status === 503 ? 'warn' : 'muted'} data-testid="infra-source-badge" title={sourceTitle}>
              {sourceText}
            </Badge>
          </span>
        }
        actions={
          <>
            <button
              className="btn"
              onClick={() => {
                // 两个都调：rangeTick 把时间窗锚点推到「现在」（6h 窗口跟着走），
                // retry 保证绝对时间窗（from~to）这种 key 不变的场景也会重发一次请求。
                setRangeTick(t => t + 1);
                list.retry();
              }}
              disabled={list.loading}
              title="重新查询（时间窗锚点刷新到现在）"
            >
              {list.loading ? '刷新中…' : '刷新'}
            </button>
            <TimeRange value={win} onChange={setWin} />
          </>
        }
      />

      <div className="queryrow">
        <input
          className="input"
          data-testid="infra-search"
          value={u.q}
          onChange={e => setU({ q: e.target.value })}
          placeholder="搜索名称 / 引擎 / 区域 / 标签值"
          aria-label={`搜索${label}`}
          style={{ width: 280 }}
        />
        <span className="dim" style={{ fontSize: 11.5 }}>列头可点：前端排序（不回源）</span>
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 11.5 }}>
          Prometheus 协议 · 采集 {SCRAPE[kind]} · {visible.length}/{rows.length} 个{truncNote}
        </span>
      </div>

      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <section className="card" data-testid={`infra-kind-${kind}`}>
          <header className="card-head">
            <div className="card-title">{label}</div>
            <div className="card-sub">
              {winLabel(win)} · 数据源 {source || '未知'} · 行内指标取自 /api/v1/infra/{INFRA_PATH[kind]}
            </div>
          </header>
          <div className="card-body" style={{ padding: 0 }}>
            {/* 失败保留上一次成功的结果：错误块就地插在表格上方，而不是把列表一起清空 */}
            {list.error ? (
              <InfraError failure={list.error} kind={kind} onRetry={list.retry} />
            ) : null}

            {!list.data ? (
              list.error ? null : list.slow ? (
                <InfraSkeleton />
              ) : (
                <div style={{ minHeight: 160 }} />
              )
            ) : rows.length === 0 ? (
              <InfraEmpty
                title={`这段时间窗内没有采到任何${label}`}
                desc={`${winLabel(win)} 内 Prometheus 没有返回${label}。先确认 ${SCRAPE[kind]} 正在被抓取，或者把时间范围放宽后重试。`}
                actionLabel={emptyAction.label}
                onAction={emptyAction.run}
              />
            ) : visible.length === 0 ? (
              <InfraEmpty
                title={`没有匹配「${u.q.trim()}」的${label}`}
                desc="搜索只过滤当前已返回的行（名称 / 引擎 / 区域 / 标签值）。清空搜索即可看全部。"
                actionLabel="清空搜索"
                onAction={() => setU({ q: '' })}
              />
            ) : (
              <InfraTable
                kind={kind}
                rows={visible}
                sort={sort}
                onSort={s => setU({ sort: s.key, dir: s.dir })}
                activeId={activeName}
                onOpen={openDetail}
              />
            )}
          </div>
        </section>

        <NextSteps
          items={[
            ['用 PromQL 查同一批指标', () => nav('/metrics')],
            ['看容器（挂在这些主机上）', () => nav('/containers')],
            ['看接入与数据源配置', () => nav('/datasources')],
          ]}
        />
      </div>

      {activeName ? (
        <InfraDrawer
          kind={kind}
          name={activeName}
          row={activeRow}
          range={range}
          winText={winLabel(win)}
          onClose={closeDetail}
          onOpenLogs={() => nav('/logs?q=' + encodeURIComponent(activeName))}
          onOpenTraces={() => nav('/traces?query=' + encodeURIComponent(activeName))}
        />
      ) : null}
    </div>
  );
}
