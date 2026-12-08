// 左栏：指标目录（搜索 + 按 type 筛选 + 点选生成表达式）。
//
// 目录来自 GET /api/v1/metrics/catalog，页面内只做客户端过滤：接口没有分页参数，
// 后端对超大目录会自行截断（truncated），此时必须提示「用搜索缩小」，不能假装是全集。
import { useMemo } from 'react';
import { Button, Input, Skeleton } from '@obs/ui';
import { CircleAlert, RefreshCw, Search } from 'lucide-react';
import type { MetricCatalogEntry, MetricsCatalog } from '../../data/metrics';
import type { ResourceState } from './useMetrics';

/** 单页最多渲染多少行：几千个 <button> 会卡住主线程；超出部分明确提示用搜索缩小。 */
const VISIBLE_LIMIT = 300;

/**
 * 目录宽度 240（SigNoz Services 侧栏同值）。
 * 不能靠 .sg-left：它给的是 --w-facet（260，logs/traces 的 facets 通用值），
 * 且 .sg-left 不在 Tailwind 层里，会盖掉 w-[240px]，所以这里写死尺寸。
 */
const CATALOG_WIDTH = 240;

/** 目录项行高 24：单行（名字 + 类型徽标），不再两行堆叠。 */
const ROW_HEIGHT = 24;

export interface MetricsCatalogPanelProps {
  state: ResourceState<MetricsCatalog>;
  search: string;
  onSearch: (v: string) => void;
  type: string;
  onType: (v: string) => void;
  selected: string;
  onSelect: (m: MetricCatalogEntry) => void;
}

export function MetricsCatalogPanel(p: MetricsCatalogPanelProps) {
  const all = p.state.data?.metrics ?? [];
  const types = useMemo(() => [...new Set(all.map(m => m.type).filter(Boolean))].sort(), [all]);
  const filtered = useMemo(() => {
    const q = p.search.trim().toLowerCase();
    return all.filter(m => {
      if (p.type && m.type !== p.type) return false;
      if (!q) return true;
      return m.name.toLowerCase().includes(q) || m.help.toLowerCase().includes(q);
    });
  }, [all, p.search, p.type]);
  const shown = filtered.slice(0, VISIBLE_LIMIT);

  return (
    <aside
      className="sg-left flex shrink-0 flex-col border-r border-line bg-surface"
      aria-label="指标目录"
      style={{ width: CATALOG_WIDTH, flexBasis: CATALOG_WIDTH }}
    >
      <div className="sg-panel-h flex h-9 shrink-0 items-center gap-2 border-b border-line px-3">
        <span className="font-sans text-ctl font-semibold text-t1">指标目录</span>
        <span className="text-note text-t3">
          {p.state.data ? `${filtered.length}/${all.length}` : '—'}
        </span>
        <button
          type="button"
          className="ml-auto rounded-ctl p-1 text-t3 hover:bg-surface-2 hover:text-t1"
          title="重新加载目录"
          aria-label="重新加载目录"
          onClick={p.state.retry}
        >
          <RefreshCw className={'h-3.5 w-3.5 ' + (p.state.loading ? 'animate-spin' : '')} />
        </button>
      </div>

      <div className="flex shrink-0 flex-col gap-1.5 border-b border-line px-3 py-2">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2 h-3.5 w-3.5 -translate-y-1/2 text-t3" />
          <Input
            value={p.search}
            onChange={e => p.onSearch(e.target.value)}
            placeholder="搜索指标名 / 说明"
            aria-label="搜索指标"
            data-testid="metrics-catalog-search"
            className="h-7 pl-7 text-note"
          />
        </div>
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="按类型筛选">
          {['', ...types].map(t => (
            <button
              key={t || 'all'}
              type="button"
              aria-pressed={p.type === t}
              onClick={() => p.onType(t)}
              className={
                'rounded-ctl border px-1.5 py-[1px] text-note transition-colors ' +
                (p.type === t
                  ? 'border-primary/40 bg-primary/10 font-semibold text-primary'
                  : 'border-line text-t2 hover:bg-surface-2')
              }
            >
              {t || '全部'}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {p.state.data === null && p.state.loading ? (
          <div className="flex flex-col" aria-busy="true">
            {Array.from({ length: 12 }).map((_, i) => (
              <div key={i} className="flex items-center px-3" style={{ height: ROW_HEIGHT }}>
                <Skeleton className="h-3 w-40" />
              </div>
            ))}
          </div>
        ) : p.state.error && p.state.error.status === 503 ? (
          // 数据源未配置已由页面顶部的单行警示条说明（含重试）：这里只留一行「目录不可用」，不再重复整块。
          <div className="px-3 py-2 text-[11px] text-warn" role="alert" data-testid="metrics-catalog-error">
            指标目录不可用：数据源未配置（HTTP 503）
          </div>
        ) : p.state.error ? (
          <div className="flex flex-col items-start gap-2 p-3 text-note" role="alert" data-testid="metrics-catalog-error">
            <div className="flex items-center gap-1.5 font-medium text-bad">
              <CircleAlert className="h-3.5 w-3.5" />
              指标目录加载失败
            </div>
            <div className="font-mono break-all text-t2">
              {p.state.error.status ? `HTTP ${p.state.error.status} · ` : ''}
              {p.state.error.message}
            </div>
            <div className="text-t3">目录不可用时仍可在右侧手写 PromQL 查询。</div>
            <Button size="sm" variant="outline" onClick={p.state.retry}>
              重试
            </Button>
          </div>
        ) : shown.length === 0 ? (
          <div className="flex flex-col items-start gap-2 p-3 text-note text-t3" data-testid="metrics-catalog-empty">
            <span>没有匹配的指标。</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                p.onSearch('');
                p.onType('');
              }}
            >
              清除筛选
            </Button>
          </div>
        ) : (
          <ul className="m-0 flex list-none flex-col p-0">
            {shown.map(m => (
              <li key={m.name}>
                {/* 单行：等宽名字（12px）+ 类型徽标（11px）。unit/help 进 title，不再占第二行。 */}
                <button
                  type="button"
                  data-testid="metrics-catalog-item"
                  data-metric={m.name}
                  aria-pressed={p.selected === m.name}
                  title={[m.unit, m.help].filter(Boolean).join(' · ') || m.name}
                  onClick={() => p.onSelect(m)}
                  className={
                    // 原生 <button> 没有 preflight：这里显式归零 UA 的 2px outset 边框与按钮底色，只留 1px 分隔线。
                    'flex w-full items-center gap-1.5 border-0 border-b border-line px-3 text-left transition-colors ' +
                    (p.selected === m.name ? 'bg-primary/10' : 'bg-transparent hover:bg-surface-2')
                  }
                  style={{ height: ROW_HEIGHT }}
                >
                  <span className="sg-mono min-w-0 flex-1 truncate font-medium text-t1">{m.name}</span>
                  <span className="shrink-0 rounded-ctl border border-line px-1 text-[11px] leading-[14px] text-t3">
                    {m.type || '—'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {filtered.length > shown.length ? (
          <div className="px-3 py-2 text-[11px] text-t3">
            只显示前 {VISIBLE_LIMIT} 个（共 {filtered.length} 个），用搜索缩小范围。
          </div>
        ) : null}
        {p.state.data?.truncated ? (
          <div className="px-3 py-2 text-[11px] text-warn">
            后端已截断目录（指标名过多），列表不是全集，请用搜索定位。
          </div>
        ) : null}
      </div>
    </aside>
  );
}
