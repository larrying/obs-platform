// 日志浏览器（真实数据）：POST /api/v1/query + /logs/fields + /logs/{id}/context。
//
// 交互对照 docs/product/interaction-design.md：
//   P1 查询条（时间范围芯片 / chips ⇄ DSL / 回车提交 / URL 深链）
//   P2 四视图（List / Table / Chart / Live，切视图不动查询与时间范围；>350 行虚拟滚动）
//   P3 详情抽屉（行点击不跳页、Esc 关闭、?activeId=、j/k 上下切换）
//   P4 实体芯片（详情里的 service chip 点开即按服务过滤）
//   P5 空态 / 800ms 骨架屏 / 原地错误块
//   P6 键盘（Esc · / · j/k · o/Enter · ?）
//   §3.2 facets 侧栏（字段 Top5 + 其余 N；点值叠加/取消条件；可收起，?facets=0|1）
//
// 「本次查询命中 N 条」的 N 一律原样取自接口字段（列表取 rows.length，图表取 scalar.value），
// 并在同一行标出取的是哪个字段，便于用 curl 手工核对。
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Badge } from '@obs/ui';
import { useGlobalWin, useUrlState } from '../hooks';
import { Kbd, absLabel, tsFull, winLabel, winToRange } from '../ui';
import { QueryBar, type LogPanel } from '../components/logs/QueryBar';
import { FacetsSidePanel } from '../components/logs/FacetsSidePanel';
import { LogRowsView } from '../components/logs/LogList';
import { SeverityChart } from '../components/logs/SeverityChart';
import { LogDetailDrawer } from '../components/logs/LogDetailDrawer';
import { EmptyBlock, ErrorBanner, ErrorBlock, HitCount, LOG_ROW_H, RESULT_HEAD_H, ResultSkeleton } from '../components/logs/ResultStates';
import { LogResultActions } from '../components/logs/LogResultActions';
import { useLiveTail, useLogFields, useLogQuery, useLogRows, type ApiFailure } from '../components/logs/useLogQuery';
import { persistFacetsCollapsed, readFacetsCollapsed, type FacetField } from '../data/facets';
import {
  FIELD_OPS,
  LOG_VIEW_DEFAULT_COLUMNS,
  chipsToDsl,
  parseFilterDsl,
  parseLogColumns,
  serializeLogColumns,
  suggestValues,
  type FilterChip,
  type LogColumn,
  type LogQueryParams,
  type LogQueryResult,
} from '../data/logs';

/** 单次 rows 查询上限（后端固定 limit；到顶时页面明确提示，不静默截断）。 */
const ROW_LIMIT = 500;

/** 列表底部「加载更多」行高：固定 36px，按钮文案在「加载更多 / 加载中… / 已经到底了」之间切换时不改布局。 */
const LOAD_MORE_H = 36;

/** facets 侧栏宽度：R4 按 SigNoz 日志页的 240（链路页仍用 data/facets 的 260，不在本车道）。 */
const FACET_PANEL_W = 240;

function asPanel(v: string): LogPanel {
  return v === 'table' || v === 'chart' || v === 'live' ? v : 'list';
}

function readPinned(from: string, to: string): { from: number; to: number } | null {
  if (!from || !to) return null;
  const f = Number(from);
  const t = Number(to);
  if (!Number.isFinite(f) || !Number.isFinite(t) || t <= f) return null;
  return { from: f, to: t };
}

/** 桶宽按时长自适应：6h 用 5m、24h 用 15m，避免 7 天图变成几千根 1px 细线。 */
function stepFor(spanMs: number): string {
  if (spanMs <= 3600_000) return '1m';
  if (spanMs <= 6 * 3600_000) return '5m';
  if (spanMs <= 24 * 3600_000) return '15m';
  if (spanMs <= 7 * 86400_000) return '1h';
  return '6h';
}

/** 图表响应里所有桶的计数求和：用来和 scalar.value 对账（不一致就在页面上标出来）。 */
function seriesTotal(data: LogQueryResult | null): number {
  if (!data || data.type !== 'series') return 0;
  let sum = 0;
  for (const s of data.series) for (const [, v] of s.points) sum += v;
  return sum;
}

export default function Logs() {
  const [gwin, setGwin] = useGlobalWin('6h');
  const [u, setU] = useUrlState({
    panel: 'list',
    filter: '',
    from: '',
    to: '',
    activeId: '',
    // 兼容既有跨页深链：/logs?q=<文本>（服务页/容器页/模式页）与 /logs?pattern=…
    q: '',
    pattern: '',
    // facets 侧栏展开状态：'' = 没指定（用 localStorage），'0' 收起，'1' 展开
    facets: '',
    // 可见列：逗号分隔的列名（空 = 用当前视图的默认列，见 LOG_VIEW_DEFAULT_COLUMNS）
    cols: '',
  });
  const panel = asPanel(u.panel);
  /** 列表与表格渲染同一组列；?cols= 缺省时按视图取默认列（与引入列选择之前一致）。 */
  const rowsMode = panel === 'table' ? 'table' : 'list';
  const columns = useMemo<LogColumn[]>(
    () => parseLogColumns(u.cols) ?? [...LOG_VIEW_DEFAULT_COLUMNS[rowsMode]],
    [u.cols, rowsMode],
  );
  const [runTick, setRunTick] = useState(0);
  // facets 侧栏收起：URL ?facets=0|1 优先（深链、刷新、后退都一致），否则用上次的 localStorage 偏好。
  const [facetsPref, setFacetsPref] = useState(() => readFacetsCollapsed());
  const facetsCollapsed = u.facets ? u.facets === '0' : facetsPref;
  const setFacetsCollapsed = (next: boolean) => {
    persistFacetsCollapsed(next);
    setFacetsPref(next);
    setU({ facets: next ? '0' : '1' });
  };
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const [helpOpen, setHelpOpen] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // 时间范围：URL 的 from/to（图表下钻/深链）优先，否则跟随顶栏全局时间窗。
  const pinned = useMemo(() => readPinned(u.from, u.to), [u.from, u.to]);
  const range = useMemo(
    () => pinned ?? winToRange(gwin),
    // runTick 参与：点刷新时重新取「现在」，否则 6h 窗口会一直停在首次渲染的时刻。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pinned?.from, pinned?.to, gwin, runTick],
  );

  // 顶栏改时间窗 = 用户要换范围：清掉页面里固定的 from/to，避免两套时间入口打架。
  const lastWin = useRef(gwin);
  useEffect(() => {
    if (lastWin.current === gwin) return;
    lastWin.current = gwin;
    if (u.from || u.to) setU({ from: '', to: '' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gwin]);

  // filter 的唯一真源是 URL；q 是旧链接的兼容入口，统一折算成 body CONTAINS。
  const committed = u.filter || (u.q ? chipsToDsl([{ field: 'body', op: 'CONTAINS', value: u.q }]) : '');
  const parsed = useMemo(() => parseFilterDsl(committed), [committed]);
  const [draft, setDraft] = useState(committed);
  useEffect(() => {
    setDraft(committed);
  }, [committed]);
  const parseError = commitError ?? (parsed.ok ? null : parsed.error);

  const applyChips = (chips: FilterChip[]) => {
    setCommitError(null);
    setU({ filter: chipsToDsl(chips), q: '' });
    setRunTick(t => t + 1);
  };

  const submit = () => {
    const next = parseFilterDsl(draft);
    if (!next.ok) {
      // 非法表达式就地报错，不提交、不清空结果（P1）。
      setCommitError(next.error);
      return;
    }
    setCommitError(null);
    setU({ filter: next.dsl, q: '' });
    setRunTick(t => t + 1);
  };

  const filter = parsed.ok ? parsed.dsl : '';

  /**
   * 分面取值被点击：走与 chips 完全同一条路径（applyChips → chipsToDsl → URL → 查询）。
   * 同一字段只能有一个条件（后端只解释单值 AND），所以「再点同一值」= 去掉该字段的全部条件。
   */
  const toggleFacetValue = (field: FacetField, value: string) => {
    const applied = parsed.chips.some(c => c.field === field && c.value === value);
    const rest = parsed.chips.filter(c => c.field !== field);
    applyChips(applied ? rest : [...rest, { field, op: FIELD_OPS[field][0], value }]);
  };
  const step = stepFor(range.to - range.from);

  const rowsParams: LogQueryParams | null =
    parsed.ok && panel !== 'chart'
      ? { from: range.from, to: range.to, filter, groupBy: [], step: '', limit: ROW_LIMIT, requestType: 'rows' }
      : null;
  const seriesParams: LogQueryParams | null =
    parsed.ok && panel === 'chart'
      ? { from: range.from, to: range.to, filter, groupBy: ['severity'], step, requestType: 'series' }
      : null;
  const scalarParams: LogQueryParams | null =
    parsed.ok && panel === 'chart'
      ? { from: range.from, to: range.to, filter, groupBy: [], step: '', requestType: 'scalar' }
      : null;

  const rowsQ = useLogRows(rowsParams, runTick, panel);
  const seriesQ = useLogQuery(seriesParams, runTick);
  const scalarQ = useLogQuery(scalarParams, runTick);
  const fieldsQ = useLogFields();

  // 第一页（命中数 / 耗时 / 扫描 的口径）：分页不会改写它。
  const rows = useMemo(() => (rowsQ.data?.type === 'rows' ? rowsQ.data.rows : []), [rowsQ.data]);
  const series = useMemo(() => (seriesQ.data?.type === 'series' ? seriesQ.data.series : []), [seriesQ.data]);
  const scalar = scalarQ.data?.type === 'scalar' ? scalarQ.data.value : null;

  const live = useLiveTail({
    filter,
    enabled: panel === 'live' && parsed.ok,
    seed: rows,
    seedKey: `${range.from}|${range.to}|${filter}|${runTick}`,
  });
  // 列表/表格渲染「已加载的全部行」（第一页 + 追加页）；Live 用自己的轮询结果。
  const displayRows = panel === 'live' ? live.rows : rowsQ.rows;

  const chartMode = panel === 'chart';
  // 只有 List / Table 分页：Live 自己轮询追加（不分页），图表视图没有行可分页。
  const pagedView = !chartMode && panel !== 'live';
  const dataReady = chartMode ? seriesQ.data !== null : rowsQ.data !== null;
  const loading = chartMode ? seriesQ.loading || scalarQ.loading : rowsQ.loading;
  const slow = chartMode ? seriesQ.slow || scalarQ.slow : rowsQ.slow;
  const error = chartMode ? (seriesQ.error ?? scalarQ.error) : rowsQ.error;
  const stats = chartMode ? seriesQ.data?.stats : rowsQ.data?.stats;

  const suggestions = useMemo(
    () => ({
      severity: suggestValues('severity', rows),
      service: suggestValues('service', rows),
      body: [],
    }),
    [rows],
  );

  const clearEmpty = () => {
    if (parsed.ok && parsed.chips.length) applyChips([]);
    else if (pinned) setU({ from: '', to: '' });
    else setGwin('24h');
  };
  const emptyLabel = parsed.ok && parsed.chips.length ? '清除筛选' : pinned ? '跟随顶栏时间窗' : '扩大到过去 24 小时';

  // ---- 选择 / 抽屉 / 键盘 -------------------------------------------------
  useEffect(() => {
    setSelectedIndex(i => (i >= displayRows.length ? displayRows.length - 1 : i));
  }, [displayRows.length]);

  const scrollToIndex = (i: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const top = i * LOG_ROW_H;
    if (top < el.scrollTop || top + LOG_ROW_H > el.scrollTop + el.clientHeight) {
      el.scrollTo({ top: Math.max(0, top - el.clientHeight / 2) });
    }
  };

  useEffect(() => {
    if (!u.activeId) return;
    const i = displayRows.findIndex(r => r.id === u.activeId);
    if (i >= 0) {
      setSelectedIndex(i);
      scrollToIndex(i);
    }
  }, [u.activeId, displayRows]);

  const openIndex = (i: number) => {
    const row = displayRows[i];
    if (!row) return;
    setSelectedIndex(i);
    setU({ activeId: row.id });
  };

  const moveSelection = (delta: 1 | -1) => {
    if (!displayRows.length) return;
    if (panel === 'chart' && !u.activeId) return;
    const base = selectedIndex < 0 ? (delta > 0 ? -1 : displayRows.length) : selectedIndex;
    const next = Math.max(0, Math.min(displayRows.length - 1, base + delta));
    setSelectedIndex(next);
    if (u.activeId) setU({ activeId: displayRows[next].id });
    scrollToIndex(next);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        !!target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);

      if (e.key === 'Escape') {
        if (helpOpen) {
          setHelpOpen(false);
          return;
        }
        if (typing) {
          target.blur();
          return;
        }
        if (u.activeId) setU({ activeId: '' });
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // 浮层（Select / Popover）开着时把按键留给它
      if (document.querySelector('[data-radix-popper-content-wrapper]')) return;

      if (e.key === '/' && !typing) {
        e.preventDefault();
        inputRef.current?.focus();
        return;
      }
      if (e.key === '?' && !typing) {
        e.preventDefault();
        setHelpOpen(v => !v);
        return;
      }
      if (typing) return;
      if (e.key === 'j' || e.key === 'k') {
        e.preventDefault();
        moveSelection(e.key === 'j' ? 1 : -1);
        return;
      }
      if (e.key === 'o' || e.key === 'Enter') {
        if (selectedIndex >= 0 && selectedIndex < displayRows.length) {
          e.preventDefault();
          openIndex(selectedIndex);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [helpOpen, displayRows, selectedIndex, u.activeId, panel]);

  const resetKey = `${range.from}|${range.to}|${filter}`;
  const total = chartMode ? seriesTotal(seriesQ.data) : 0;
  const totalMatches = scalar !== null && total === scalar;

  let body: ReactNode;
  if (!parsed.ok) {
    // URL 里的表达式非法时不发查询（保留上一次结果）；结果区给出可执行动作，避免一片空白。
    body = (
      <EmptyBlock
        title="过滤表达式无效，未执行查询"
        desc={parsed.error}
        actionLabel="清空筛选"
        onAction={() => {
          setCommitError(null);
          setDraft('');
          setU({ filter: '', q: '' });
        }}
        testId="logs-invalid-filter"
      />
    );
  } else if (!dataReady) {
    body = slow ? (
      <ResultSkeleton rows={12} />
    ) : error ? (
      <ErrorBlock failure={error} onRetry={() => setRunTick(t => t + 1)} />
    ) : (
      <div className="flex-1" />
    );
  } else if (chartMode) {
    body = series.length === 0 ? (
      <EmptyBlock
        title={parsed.ok && parsed.chips.length ? '没有匹配的日志' : '这个时间范围内没有日志'}
        desc="图表按 severity 堆叠；当前条件下每个时间桶都是 0。可以清除筛选或放宽时间范围。"
        actionLabel={emptyLabel}
        onAction={clearEmpty}
      />
    ) : (
      <div className="sg-panel flex min-h-0 flex-1 flex-col gap-2 p-3">
        <div className="flex items-center gap-3 text-note text-t3">
          <span>按 severity 堆叠 · 步长 {step}</span>
          <span>点任意柱子可把时间范围固定到该桶（可再点「跟随顶栏」恢复）</span>
          <span className="ml-auto">
            severity 序列求和 {total.toLocaleString('zh-CN')}
            {scalar === null ? ' · scalar 计算中…' : totalMatches ? ' = scalar.value ✓' : ` ≠ scalar.value ${scalar}`}
          </span>
        </div>
        <SeverityChart
          series={series}
          from={range.from}
          to={range.to}
          stepMs={seriesQ.data?.stats.stepMs ?? 0}
          onDrill={(from, to) => setU({ from: String(from), to: String(to) })}
        />
      </div>
    );
  } else if (displayRows.length === 0) {
    body = (
      <EmptyBlock
        title={parsed.ok && parsed.chips.length ? '没有匹配的日志' : '这个时间范围内没有日志'}
        desc="后端返回 0 行。可以清除筛选、跟随顶栏时间窗，或直接扩大到过去 24 小时再看。"
        actionLabel={emptyLabel}
        onAction={clearEmpty}
      />
    );
  } else {
    body = (
      <LogRowsView
        mode={rowsMode}
        rows={displayRows}
        columns={columns}
        selectedIndex={selectedIndex}
        activeId={u.activeId}
        onSelect={setSelectedIndex}
        onOpen={openIndex}
        scrollRef={scrollRef}
        resetKey={resetKey + (panel === 'live' ? '|live' : '')}
        onScrollTopChange={panel === 'live' ? live.handleScroll : undefined}
      />
    );
  }

  return (
    <div className="sg-page flex h-full min-h-0 flex-col bg-page text-t1">
      <header className="sg-toolbar flex h-12 shrink-0 items-center gap-2 border-b border-line bg-surface px-4">
        <h1 className="sg-title m-0 font-sans text-[20px] font-semibold tracking-tight text-t1">日志</h1>
        <Badge variant="muted">真实数据 · /api/v1/query</Badge>
      </header>

      <QueryBar
        draft={draft}
        parseError={parseError}
        onDraftChange={v => {
          setDraft(v);
          setCommitError(null);
        }}
        onCommit={submit}
        chips={parsed.chips}
        onChipsChange={applyChips}
        fields={fieldsQ.fields}
        fieldsError={fieldsQ.error}
        onRetryFields={fieldsQ.retry}
        valueSuggestions={suggestions}
        panel={panel}
        onPanelChange={next => setU({ panel: next })}
        rangeLabel={pinned ? absLabel(`${pinned.from}~${pinned.to}`) : winLabel(gwin)}
        rangeDetail={`${tsFull(range.from)} → ${tsFull(range.to)}（${pinned ? 'URL 固定的绝对区间' : '跟随顶栏 ' + gwin}）`}
        pinned={!!pinned}
        onClearPin={() => setU({ from: '', to: '' })}
        loading={loading}
        onRefresh={() => setRunTick(t => t + 1)}
        onOpenHelp={() => setHelpOpen(true)}
        inputRef={inputRef}
      />

      {u.pattern ? (
        <div className="flex items-center gap-2 border-b border-warn/40 bg-warn/10 px-4 py-1.5 text-note text-warn">
          <span>
            链接里的 <span className="font-mono">pattern</span> 来自「模式」页，本期日志浏览器不按模板过滤；当前展示的是该时间窗内的全部日志。
          </span>
          <button
            type="button"
            className="sg-link ml-auto text-primary hover:underline"
            onClick={() => setU({ pattern: '' })}
          >
            知道了
          </button>
        </div>
      ) : null}

      {dataReady && error ? <ErrorBanner failure={error} onRetry={() => setRunTick(t => t + 1)} /> : null}

      {/* §3.2 facets 侧栏 + 结果区：侧栏只占左侧一列，收起时宽度降到 0（结果区跟着变宽）。 */}
      <div className="sg-split flex min-h-0 flex-1">
        <FacetsSidePanel
          width={FACET_PANEL_W}
          from={range.from}
          to={range.to}
          filter={filter}
          runTick={runTick}
          interactive={parsed.ok}
          chips={parsed.chips}
          onToggleValue={toggleFacetValue}
          emptyActionLabel={parsed.chips.length ? '清空筛选' : emptyLabel}
          onEmptyAction={clearEmpty}
          collapsed={facetsCollapsed}
          onToggleCollapsed={() => setFacetsCollapsed(!facetsCollapsed)}
          onAutoCollapse={() => setU({ facets: '0' })}
        />

        {/* 这里不套 .sg-panel：它是 overflow:hidden，会把「列」弹层裁掉（弹层是本列的绝对定位子元素）。 */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* 结果区计数条：单行 32px。命中数 · 耗时/扫描 · 列选择/导出 全部靠右对齐（不分两行） */}
          <div
            className="sg-panel-h flex shrink-0 items-center gap-2 border-b border-line bg-surface whitespace-nowrap"
            style={{ height: RESULT_HEAD_H }}
          >
            <div className="ml-auto flex min-w-0 items-center gap-2">
              {chartMode && scalar === null ? (
                <span className="text-note text-t2">本次查询命中 计算中…</span>
              ) : (
                <HitCount
                  n={chartMode ? (scalar ?? 0) : rows.length}
                  source={
                    chartMode
                      ? '取自接口 scalar.value'
                      : `取自接口 rows.length（第一页）· limit ${ROW_LIMIT}${panel === 'live' ? '（初始查询）' : ''}`
                  }
                />
              )}

              {panel === 'live' ? (
                <span className="truncate text-note text-t3" data-testid="logs-live-count">
                  实时追加 {live.appended} 条 · 当前展示 {live.rows.length} 条（上限 1000）
                </span>
              ) : null}
              {pagedView && rows.length >= ROW_LIMIT && rowsQ.hasMore ? (
                <span className="truncate text-note text-warn">首屏已到 limit {ROW_LIMIT}，下方「加载更多」继续取</span>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-2 text-note text-t3">
              {panel === 'live' ? <LiveControl live={live} /> : null}
              {loading ? <span>查询中…</span> : null}
              {stats ? (
                <span data-testid="logs-stats" className="sg-num">
                  耗时 {stats.durationMs}ms · 扫描 {stats.rowsScanned.toLocaleString('zh-CN')} 行
                </span>
              ) : null}

              {/* 列选择 + 导出：导出吃的就是当前结果（最多 ROW_LIMIT 行）和当前可见列。 */}
              <LogResultActions
                columns={columns}
                onColumnsChange={next => setU({ cols: serializeLogColumns(next) })}
                rows={displayRows}
                from={range.from}
                to={range.to}
                limit={ROW_LIMIT}
              />
            </div>
          </div>

          {body}

          {/* 列表底部的游标分页行：追加只在尾部加行，resetKey 没变 → 滚动位置不动。 */}
          {pagedView && displayRows.length > 0 ? (
            <LoadMoreBar
              loaded={displayRows.length}
              hasMore={rowsQ.hasMore}
              loading={rowsQ.loading || rowsQ.loadingMore}
              error={rowsQ.loadMoreError}
              onLoadMore={rowsQ.loadMore}
            />
          ) : null}
        </div>
      </div>

      {u.activeId ? (
        <LogDetailDrawer
          activeId={u.activeId}
          rows={displayRows}
          onClose={() => setU({ activeId: '' })}
          onMove={delta => moveSelection(delta)}
          onFilterValue={chip => applyChips([...parsed.chips.filter(c => c.field !== chip.field), chip])}
        />
      ) : null}

      {helpOpen ? <HelpOverlay onClose={() => setHelpOpen(false)} /> : null}
    </div>
  );
}

/**
 * 列表底部的游标分页行（高 36 固定）：左边「加载更多」按钮，右边「已加载 N 条」。
 *
 * 到底后按钮换成不可点的「已经到底了 · 共 N 条」——高度与加载中一致，切换文案不会让结果区跳动。
 * 追加失败时错误也只出现在这一行里：已有行不动，按钮仍是「加载更多」（再点 = 重试）。
 */
function LoadMoreBar({
  loaded,
  hasMore,
  loading,
  error,
  onLoadMore,
}: {
  loaded: number;
  hasMore: boolean;
  /** 首屏重取或追加页在飞：按钮显示「加载中…」并禁用，高度不变。 */
  loading: boolean;
  error: ApiFailure | null;
  onLoadMore: () => void;
}) {
  return (
    <div
      className="flex shrink-0 items-center gap-3 border-t border-line bg-surface px-4 text-note"
      style={{ height: LOAD_MORE_H }}
    >
      <button
        type="button"
        data-testid="logs-load-more"
        className="rounded-ctl border border-line-2 px-2 py-[1px] text-note text-t1 hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-60"
        disabled={!hasMore || loading}
        title={loading ? '加载中：底部行高固定 36px，追加后滚动位置不变' : undefined}
        onClick={onLoadMore}
      >
        {loading ? '加载中…' : hasMore ? '加载更多' : `已经到底了 · 共 ${loaded.toLocaleString('zh-CN')} 条`}
      </button>
      <span data-testid="logs-load-state" className="sg-num truncate text-t3">
        已加载 {loaded.toLocaleString('zh-CN')} 条{hasMore ? '' : ' · 已经到底了'}
      </span>
      {error ? (
        <span className="truncate text-bad" role="alert" title={error.message}>
          加载下一页失败（{error.status || '网络'}）
        </span>
      ) : null}
    </div>
  );
}

/** Live 暂停/恢复：暂停后不再轮询（不追加），滚回顶部自动恢复。 */
function LiveControl({ live }: { live: ReturnType<typeof useLiveTail> }) {
  const paused = live.paused || live.autoPaused;
  return (
    <>
      {live.error ? (
        <span className="text-bad" role="alert" title={live.error.message}>
          实时轮询失败（{live.error.status || '网络'}）
        </span>
      ) : null}
      {live.autoPaused && !live.paused ? <span>已滚离顶部，自动暂停</span> : null}
      <button
        type="button"
        data-testid="logs-live-toggle"
        className="rounded-ctl border border-line-2 px-2 py-[1px] text-note text-t1 hover:bg-surface-2"
        onClick={() => (paused ? live.resume() : live.pause())}
      >
        {paused ? '继续' : '暂停'}
      </button>
    </>
  );
}

/** P6 `?`：快捷键帮助浮层（只列本期真正实现的键，不做可自定义）。 */
function HelpOverlay({ onClose }: { onClose: () => void }) {
  const items: [string, string][] = [
    ['Esc', '关闭详情抽屉 / 退出输入框'],
    ['/', '聚焦查询条'],
    ['j / k', '下一条 / 上一条（抽屉打开时同步切换）'],
    ['o / Enter', '打开选中行的详情'],
    ['?', '打开 / 关闭本浮层'],
    ['Shift+Enter', '表达式内换行（回车才提交）'],
    ['Enter', '在查询条里提交并运行'],
  ];
  return (
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center bg-black/40 pt-28 dark:bg-black/60"
      onClick={onClose}
      role="presentation"
    >
      <div
        className="w-[440px] max-w-[94vw] rounded-ctl border border-line bg-surface p-4 shadow-xl"
        role="dialog"
        aria-modal="true"
        aria-label="快捷键"
        onClick={e => e.stopPropagation()}
      >
        <div className="mb-2 flex items-center justify-between">
          <span className="font-sans text-ctl font-semibold text-t1">快捷键</span>
          <button type="button" className="text-note text-primary hover:underline" onClick={onClose}>
            关闭
          </button>
        </div>
        <dl className="m-0 flex flex-col divide-y divide-line">
          {items.map(([key, desc]) => (
            <div key={key} className="flex items-center gap-3 py-1.5 text-note">
              <dt className="w-24 shrink-0">
                <Kbd>{key}</Kbd>
              </dt>
              <dd className="m-0 text-t2">{desc}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}
