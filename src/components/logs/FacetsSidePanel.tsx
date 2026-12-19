// P1/P2 的左侧 facets 侧栏：字段 → 取值 + 条数，点值即叠加过滤条件。
//
// 交互出处：SigNoz LogsExplorer 左侧栏 + Langfuse 的计数式筛选（docs/design-namespace.md §3.2）。
// 我们的取舍：
//   · 取值按钮**只**调用页面已有的 applyChips 路径（logs.tsx 里同一个函数），
//     侧栏不自己拼 DSL —— 否则 chips、表达式输入框、URL 会出现第三套真值；
//   · 计数只有一个来源（POST /api/v1/facets，一个请求统 5 个字段），改筛选后随 filter 重算，
//     节奏与 useLogQuery 一致（只有回车/点 chip/刷新才会变），不在每次击键时发请求；
//   · 接口没就绪时给「分类统计不可用（接口未就绪）」，不用占位数字撑住侧栏。
import { useEffect, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import {
  FACET_FIELDS,
  FACET_FIELD_LABEL,
  FACET_PANEL_WIDTH,
  facetValueTestId,
  fetchFacets,
  isFacetsUnavailable,
  type FacetField,
  type FacetFieldResult,
  type FacetsResult,
  type FacetsSignal,
} from '../../data/facets';
import { SKELETON_DELAY_MS, toApiFailure, type ApiFailure } from './useLogQuery';

interface FacetsQueryState<F extends string> {
  data: FacetsResult<F> | null;
  loading: boolean;
  /** 已加载超过 800ms：只有这时才画骨架屏（P5，快请求不该闪一下骨架）。 */
  slow: boolean;
  error: ApiFailure | null;
}

/**
 * 分类统计取数。key 只由「已提交的 filter + 时间窗 + runTick」组成，
 * 与 useLogQuery 同一个节奏：输入框打字不会触发，回车/点 chip/点刷新才会重取。
 * enabled=false（过滤表达式非法）时不发请求，也保留上一次的成功结果。
 */
function useFacetsQuery<F extends string>(opts: {
  from: number;
  to: number;
  filter: string;
  runTick: number;
  enabled: boolean;
  signal: FacetsSignal;
  fields: readonly F[];
}) {
  const [state, setState] = useState<FacetsQueryState<F>>({ data: null, loading: false, slow: false, error: null });
  const [tick, setTick] = useState(0);
  const key = opts.enabled ? [opts.from, opts.to, opts.filter, opts.signal, opts.fields.join(',')].join('|') : '';

  useEffect(() => {
    if (!key) {
      setState(s => ({ ...s, loading: false, slow: false }));
      return;
    }
    const ctrl = new AbortController();
    let alive = true;
    setState(s => ({ ...s, loading: true, error: null }));
    const slowTimer = setTimeout(() => {
      if (alive) setState(s => ({ ...s, slow: true }));
    }, SKELETON_DELAY_MS);
    fetchFacets({ from: opts.from, to: opts.to, filter: opts.filter, signal: opts.signal, fields: opts.fields }, ctrl.signal)
      .then(data => {
        if (!alive) return;
        setState({ data, loading: false, slow: false, error: null });
      })
      .catch(err => {
        if (!alive || (err as { name?: string })?.name === 'AbortError') return;
        setState(s => ({ data: s.data, loading: false, slow: false, error: toApiFailure(err) }));
      });
    return () => {
      alive = false;
      clearTimeout(slowTimer);
      ctrl.abort();
    };
    // key 已经编码了 from/to/filter；tick 用于「重试」，runTick 让页面刷新时一起重取。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick, opts.runTick]);

  return { ...state, retry: () => setTick(t => t + 1) };
}

export interface FacetsSidePanelProps<F extends string = FacetField> {
  from: number;
  to: number;
  /** 侧栏宽度（px），默认取 data/facets 的 FACET_PANEL_WIDTH（日志页 R4 传 240）。 */
  width?: number;
  /** 已提交的过滤表达式（输入框里未提交的草稿不参与）。 */
  filter: string;
  /** 页面刷新计数：点「刷新」时侧栏跟着重取。 */
  runTick: number;
  /** 过滤表达式非法时不发请求、禁用取值（点分面会静默丢掉非法子句）。 */
  interactive: boolean;
  /** 当前生效的条件（只用来判断取值是否已选中；字段类型不参与泛型推断）。 */
  chips: ReadonlyArray<{ field: string; value: string }>;
  onToggleValue: (field: F, value: string) => void;
  /** 无任何取值时的动作（复用结果区空态的「清空筛选 / 跟随顶栏 / 扩大窗口」）。 */
  emptyActionLabel: string;
  onEmptyAction: () => void;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  /**
   * 该信号不支持分类统计时的自动收起（404/405/501）。
   * 与"用户主动收起"分开：自动收起**不能**写 localStorage，
   * 否则链路页（不支持 facets）会把全局偏好写成"收起"，进日志页也变成收起。
   */
  onAutoCollapse?: () => void;
  /** 信号：默认 logs（日志页行为不变）；链路页传 traces。 */
  signal?: FacetsSignal;
  /** 字段白名单与顺序，默认日志的 5 个字段。 */
  fields?: readonly F[];
  /** 侧栏标题，默认「分类统计」。 */
  title?: string;
  /** 字段的中文标签，默认取日志的 FACET_FIELD_LABEL。 */
  fieldLabel?: (name: F) => string;
  /** 取值的显示文本（仅改展示，过滤/URL/title 仍用原始 value）。 */
  formatValue?: (name: F, value: string) => ReactNode;
}

export function FacetsSidePanel<F extends string = FacetField>(p: FacetsSidePanelProps<F>) {
  const width = p.width ?? FACET_PANEL_WIDTH;
  const fields = p.fields ?? (FACET_FIELDS as unknown as readonly F[]);
  const labelOf = (name: F) =>
    p.fieldLabel ? p.fieldLabel(name) : (FACET_FIELD_LABEL as Record<string, string>)[name] ?? '';
  const q = useFacetsQuery({ from: p.from, to: p.to, filter: p.filter, runTick: p.runTick, enabled: p.interactive, signal: p.signal ?? 'logs', fields });
  // 该信号根本不支持分类统计（404/405/501）时自动收起：一个整栏红色错误块
  // 比"没有这个功能"更难看，也更占用本就不够宽的横向空间。
  const unavailable = !!q.error && isFacetsUnavailable(q.error.status);
  useEffect(() => {
    if (unavailable && !p.collapsed) (p.onAutoCollapse ?? p.onToggleCollapsed)();
    // 只在状态从可用变为不可用时触发一次；依赖里不放 onToggleCollapsed，避免父组件每次渲染都重跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unavailable, p.collapsed]);

  const isActive = (field: F, value: string) => p.chips.some(c => c.field === (field as string) && c.value === value);
  const hasAnyValue = !!q.data && q.data.fields.some(f => f.values.length > 0);
  const lostData = !!q.error && !!q.data && q.data.fields.length > 0;

  let inner: ReactNode;
  if (!q.data && q.error) {
    // 没有上一次结果可保留：原地错误块（错误码 + 中文原因 + 重试），绝不显示 0 或以空态收场。
    const notReady = isFacetsUnavailable(q.error.status);
    inner = (
      <div className="flex flex-col gap-1.5 rounded-ctl border border-line bg-surface-2/40 p-2" role="alert" data-testid="facets-error">
        <span className="font-sans text-note font-medium text-t1">
          {notReady ? '分类统计不可用（接口未就绪）' : '分类统计失败'}
        </span>
        <span className="text-note text-t2">
          {notReady
            ? `POST /api/v1/facets 还没有就绪（HTTP ${q.error.status}）。侧栏不显示占位数字，计数以接口返回为准。`
            : `${q.error.status ? `HTTP ${q.error.status} · ` : ''}${q.error.message}`}
        </span>
        <button
          type="button"
          onClick={q.retry}
          className="mt-0.5 inline-flex w-fit items-center gap-1 rounded-ctl border border-line-2 px-2 py-[1px] text-note text-t1 hover:bg-surface-2"
        >
          <RefreshCw className="h-3 w-3" />
          重试
        </button>
      </div>
    );
  } else if (!q.data) {
    // 首次加载：800ms 内什么都不画（避免骨架闪一下），超过才给骨架屏。
    // 过滤表达式非法时不发请求，也不能留一块空白，要说明「为什么不更新」。
    inner = !p.interactive ? (
      <div className="rounded-ctl border border-line bg-surface-2/40 p-2 text-note text-t3">
        过滤表达式无效，分类统计暂不更新；修正表达式后自动恢复。
      </div>
    ) : q.slow ? (
      <FacetSkeleton count={fields.length} />
    ) : (
      <div className="flex-1" />
    );
  } else if (!hasAnyValue) {
    inner = (
      <div className="flex flex-col gap-1.5 rounded-ctl border border-line bg-surface-2/40 p-2 text-note" data-testid="facets-empty">
        <span className="text-t2">这个时间范围内没有可统计的取值（每个字段都是 0 行）。</span>
        <button type="button" onClick={p.onEmptyAction} className="w-fit text-primary hover:underline">
          {p.emptyActionLabel}
        </button>
      </div>
    );
  } else {
    inner = (
      <>
        {q.data.fields.map(f => (
          <FacetFieldGroup
            key={f.name}
            field={f}
            label={labelOf(f.name)}
            interactive={p.interactive}
            isActive={value => isActive(f.name, value)}
            onToggle={value => p.onToggleValue(f.name, value)}
            formatValue={p.formatValue}
          />
        ))}
      </>
    );
  }

  return (
    <div className="flex min-h-0 shrink-0">
      <aside
        data-testid="facets-panel"
        aria-label="分类统计"
        // 收起后宽度为 0：同时从无障碍树与 Tab 顺序里摘出（inert），
        // 否则会出现「看不见但能聚焦」的按钮。
        aria-hidden={p.collapsed}
        inert={p.collapsed}
        className={
          'sg-left flex min-h-0 shrink-0 flex-col overflow-hidden bg-surface ' +
          (p.collapsed ? '' : 'border-r border-line')
        }
        style={{
          // 宽度与 flex-basis 同时给：皮肤类 .sg-left 设了固定 flex 基准，
          // 只改 width 的话收起（=0）会被 flex-basis 顶回默认宽度。
          width: p.collapsed ? 0 : width,
          flexBasis: p.collapsed ? 0 : width,
          // 皮肤类 .sg-left 自带 border-right:1px，收起后会把"宽度 0"变成 1px，
          // 同时 overflow-y:auto 还会留一条不可用的滚动条。收起时必须一起清掉。
          borderRightWidth: p.collapsed ? 0 : undefined,
          overflow: p.collapsed ? 'hidden' : undefined,
        }}
      >
        {/* 32px 头：高度与结果区计数条一致（.sg-panel-h） */}
        <div className="sg-panel-h flex shrink-0 items-center gap-2 border-b border-line">
          <span className="font-sans text-note font-semibold text-t1">{p.title ?? '分类统计'}</span>
          {q.loading ? <span className="text-note text-t3">更新中…</span> : null}
          <span className="ml-auto truncate text-note text-t3" data-testid="facets-stats">
            {q.data ? `${q.data.stats.rowsScanned.toLocaleString('zh-CN')} 行 · ${q.data.stats.durationMs}ms` : ''}
          </span>
        </div>

        {lostData ? (
          <div
            className="flex items-center gap-1 border-b border-line bg-warn/10 px-3 py-1 text-note text-warn"
            role="status"
          >
            <span className="min-w-0 truncate">
              分类统计刷新失败（{q.error?.status ? `HTTP ${q.error.status}` : '网络'}）；下方仍是上一次的计数
            </span>
            <button type="button" className="ml-auto shrink-0 text-primary hover:underline" onClick={q.retry}>
              重试
            </button>
          </div>
        ) : null}

        <div
          className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 py-1.5"
          style={{ width }}
        >
          {inner}
        </div>
      </aside>

      <button
        type="button"
        data-testid="facets-toggle"
        aria-expanded={!p.collapsed}
        aria-label={p.collapsed ? '展开分类统计侧栏' : '收起分类统计侧栏'}
        title={p.collapsed ? '展开分类统计（?facets=1）' : '收起分类统计（?facets=0）'}
        onClick={p.onToggleCollapsed}
        className="flex w-5 shrink-0 items-start justify-center border-r border-line bg-surface pt-2.5 text-t3 hover:bg-surface-2 hover:text-t1"
      >
        {p.collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronLeft className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}

function FacetFieldGroup<F extends string>(props: {
  field: FacetFieldResult<F>;
  label: string;
  interactive: boolean;
  isActive: (value: string) => boolean;
  onToggle: (value: string) => void;
  formatValue?: (name: F, value: string) => ReactNode;
}) {
  const { field, interactive } = props;
  return (
    <div
      role="group"
      aria-label={`${props.label || field.name}（${field.name}）`}
      data-testid={`facets-field-${field.name}`}
      className="flex flex-col gap-px"
    >
      {/* 字段标题行 24px、12px 字 */}
      <div className="flex h-6 items-center gap-1 px-1 text-note">
        <span className="truncate font-medium text-t1">{field.name}</span>
        <span className="truncate text-t3">{props.label}</span>
      </div>

      {field.values.length === 0 ? (
        <div className="flex h-[22px] items-center px-1 text-note text-t3">本字段无取值</div>
      ) : null}

      {field.values.map(v => {
        const active = props.isActive(v.value);
        return (
          <button
            key={v.value}
            type="button"
            aria-pressed={active}
            disabled={!interactive}
            data-testid={facetValueTestId(field.name as FacetField, v.value)}
            title={
              interactive
                ? `${field.name} = '${v.value}' · ${v.count.toLocaleString('zh-CN')} 行（点击${active ? '取消' : '叠加'}该条件）`
                : '过滤表达式无效：先修正表达式，再点分面'
            }
            onClick={() => props.onToggle(v.value)}
            className={
              // 取值行 22px；选中/悬停只用 token（--sel-bg / --surface-3），深浅色下都不会过暗
              'flex h-[22px] items-center gap-1.5 rounded-[3px] border px-1.5 text-note transition-colors ' +
              (active
                ? 'border-primary/60 bg-[var(--sel-bg)] font-medium text-t1'
                : 'border-transparent text-t1 hover:bg-surface-3') +
              (interactive ? '' : ' cursor-not-allowed opacity-60')
            }
          >
            <span className={'min-w-0 flex-1 truncate text-left' + (props.formatValue ? '' : ' font-mono')}>
              {props.formatValue ? props.formatValue(field.name, v.value) : v.value}
            </span>
            <span className="shrink-0 tabular-nums text-t3">{v.count.toLocaleString('zh-CN')}</span>
          </button>
        );
      })}

      {field.otherCount > 0 ? (
        <div
          data-testid={`facets-other-${field.name}`}
          title={
            field.truncated
              ? `Top ${field.values.length} 之外还有其它取值，与空值一起计入「其余」`
              : '没有该属性的行（空值）计入「其余」'
          }
          className="flex h-[22px] items-center px-1 text-note text-t3"
        >
          其余 {field.otherCount.toLocaleString('zh-CN')}
          {field.truncated ? '（含未展示的取值）' : ''}
        </div>
      ) : null}
    </div>
  );
}

/** 骨架屏：字段数固定，所以高度稳定（加载完成时侧栏不跳动）。 */
function FacetSkeleton({ count }: { count: number }) {
  return (
    <div className="flex flex-col gap-2.5" aria-busy="true" data-testid="facets-loading">
      {Array.from({ length: Math.max(1, count) }, (_, i) => (
        <div key={i} className="flex flex-col gap-1">
          <div className="mx-1 h-3 w-20 animate-pulse rounded bg-surface-2" />
          {[0, 1, 2].map(i => (
            <div key={i} className="mx-1 h-5 animate-pulse rounded bg-surface-2" />
          ))}
        </div>
      ))}
    </div>
  );
}
