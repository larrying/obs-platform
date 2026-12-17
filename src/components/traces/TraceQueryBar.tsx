// P1 查询条（链路版）：`[时间范围芯片] [表达式 + chips] [运行] [四视图切换] [刷新]`
//
// 与日志页同一条交互（docs/product/interaction-design.md P1）：回车才提交、非法表达式在输入框下方
// 就地报错且保留上一次结果、chips 与表达式双向同步、视图切换不改 filter/from/to。
// 差别只在 DSL：链路用 `field:value` + 双引号（见 traceFilter.ts 里为什么不能用 `=`）。
import { useState, type RefObject } from 'react';
import {
  Button,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@obs/ui';
import { Play, Plus, RefreshCw, Search, X } from 'lucide-react';
import {
  TRACE_CHIP_FIELDS,
  TRACE_CHIP_FIELD_LABEL,
  traceChipValueError,
  isTraceChipField,
  type TraceChip,
  type TraceChipField,
} from './traceFilter';
import { TRACE_SEARCH_SCOPES, scopePlaceholder, type TraceSearchScope } from './traceSearchScope';
import { LIVE_TAIL_MS } from './useLiveTail';

export type TracePanel = 'list' | 'table' | 'timeseries' | 'flame';

export const TRACE_PANELS: { id: TracePanel; label: string; hint: string }[] = [
  { id: 'table', label: '表格', hint: '可配列 + 服务端排序（点列头），列选择写进 URL ?cols=' },
  { id: 'list', label: '列表', hint: '卡片视图：每条链路一张卡，入口信息更集中（同屏条数少于表格）' },
  { id: 'timeseries', label: '时序', hint: '按 service/namespace/status 分组的耗时 p95 与条数，点桶下钻时间' },
  { id: 'flame', label: '火焰图', hint: '选中链路的火焰图（复用链路详情的同一组件）' },
];

export interface TraceQueryBarProps {
  draft: string;
  /** 本地语法错误（引号未闭合之类）：不发请求，保留上一次结果。 */
  parseError: string | null;
  /** 后端拒绝这次查询（HTTP 400，例如排序键不支持）：同样保留上一次结果，文案要与语法错误区分。 */
  serverError?: string | null;
  onDraftChange: (v: string) => void;
  onCommit: () => void;
  chips: TraceChip[];
  /** false = 表达式含 chips 表示不了的部分：chips 只展示，不接管编辑。 */
  chipsEditable: boolean;
  onChipsChange: (chips: TraceChip[]) => void;
  valueSuggestions: Partial<Record<TraceChipField, string[]>>;
  panel: TracePanel;
  onPanelChange: (p: TracePanel) => void;
  rangeLabel: string;
  rangeDetail: string;
  pinned: boolean;
  onClearPin: () => void;
  loading: boolean;
  onRefresh: () => void;
  /** 实时跟随开关（J1）：是否正在每 3s 重跑当前查询。状态本身归页面（在 URL 上）。 */
  live: boolean;
  /** 固定区间（URL from/to）下不能跟随：开关禁用并说明原因，页面同时不起定时器。 */
  liveDisabled: boolean;
  onLiveChange: (on: boolean) => void;
  /** 快捷筛选（SigNoz QuickFilters 的等价物）：追加/移除一个条件并立即查询。 */
  onQuickFilter: (clause: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** 搜索范围（缺省 all = 现行为）。只在提交时参与 DSL 组装，切换本身不触发查询。 */
  scope?: TraceSearchScope;
  onScopeChange?: (s: TraceSearchScope) => void;
}

// 快捷筛选：每个都是一个完整 DSL 子句，点一下加、再点去掉（父组件按「已存在则删」实现）。
const QUICK_FILTERS: { id: string; label: string; clause: string; title: string }[] = [
  { id: 'error', label: '只看错误', clause: 'status:error', title: '只看有错误的链路（status:error）' },
  { id: 'slow', label: '慢于 1s', clause: 'duration:>1000', title: '耗时 > 1000ms（duration:>1000）' },
  { id: 'llm', label: 'LLM 调用', clause: 'kind:llm', title: '只看 LLM 调用（kind:llm）' },
  { id: 'tool', label: '有工具调用', clause: 'tool:*', title: '任一 span 是工具调用（tool:*）' },
  { id: 'ext', label: '有外部调用', clause: '@peer.service:*', title: '任一 span 带 peer.service（外部调用）' },
];

// 输入时补全的字段：`字段:` + 常用操作符示例。对齐 SigNoz 的 QueryBuilder 提示，
// 但保持单行 DSL —— 用户也可以完全不用它，直接手打。
const FIELD_HINTS: { insert: string; hint: string }[] = [
  { insert: 'service:', hint: '服务名' },
  { insert: 'status:error', hint: '错误链路' },
  { insert: 'status:ok', hint: '正常链路' },
  { insert: 'name:', hint: '入口/操作名（支持 * 通配）' },
  { insert: 'model:', hint: '模型（支持 * 通配）' },
  { insert: 'agent:', hint: 'Agent' },
  { insert: 'app:', hint: 'LLM 应用' },
  { insert: 'session:', hint: '会话 ID' },
  { insert: 'kind:llm', hint: '只看 LLM span 所在链路' },
  { insert: 'tool:*', hint: '有工具调用' },
  { insert: 'duration:>1000', hint: '耗时大于（毫秒）' },
  { insert: 'cost:>0.01', hint: '成本大于（美元）' },
  { insert: 'tokens:>1000', hint: 'token 总数大于' },
  { insert: 'score:>=0.8', hint: '按评分筛链路（可写评估器名）' },
  { insert: '@db.namespace:', hint: 'span 属性：数据库类型' },
  { insert: '@peer.service:', hint: 'span 属性：外部调用目标' },
  { insert: '@http.status_code:500', hint: 'span 属性：HTTP 状态码' },
];

export function TraceQueryBar(p: TraceQueryBarProps) {
  const scope = p.scope ?? 'all';
  const scopeMeta = TRACE_SEARCH_SCOPES.find(s => s.id === scope);
  const [sugIdx, setSugIdx] = useState(0);
  const [adding, setAdding] = useState(false);
  const [field, setField] = useState<TraceChipField>('service');
  const [value, setValue] = useState('');
  const [addError, setAddError] = useState<string | null>(null);
  // 补全只在输入框真正聚焦时出现：分类统计点击会同步 draft，但焦点在 facet 上，
  // 若只看 suggestions 就会在查询条下方凭空弹出一个“已有取值”大框。
  const [focused, setFocused] = useState(false);
  const [sugDismissed, setSugDismissed] = useState(false);

  // 当前正在输入的「最后一个 token」→ 补全候选。空输入不弹（会挡住 chips 区）。
  const lastToken = (p.draft.split(/[\s(]/).pop() ?? '');
  const suggestions = (() => {
    // 非 all 范围此刻在搜关键词，不是在写表达式：字段建议会把人带偏，不弹。
    if (scope !== 'all') return [] as { insert: string; hint: string }[];
    if (!lastToken || lastToken.length < 1) return [] as { insert: string; hint: string }[];
    const colon = lastToken.indexOf(':');
    if (colon < 0) {
      const q = lastToken.toLowerCase();
      return FIELD_HINTS.filter(h => h.insert.toLowerCase().startsWith(q)).slice(0, 8);
    }
    const field = lastToken.slice(0, colon);
    const val = lastToken.slice(colon + 1).replace(/^\*|\*$/g, '');
    if (!isTraceChipField(field)) return [];
    const vals = (p.valueSuggestions[field] ?? [])
      .filter(v => v.toLowerCase().includes(val.toLowerCase()))
      .slice(0, 8);
    // 取值候选不加逐行“已有取值”标签：列表上方只写一次分组标题，行内只留值。
    return vals.map(v => ({ insert: `${field}:${v}`, hint: '' }));
  })();
  const sugValueField = lastToken.includes(':') ? lastToken.slice(0, lastToken.indexOf(':')) : '';
  const sugValueLabel = isTraceChipField(sugValueField) ? TRACE_CHIP_FIELD_LABEL[sugValueField] : '';
  const sugOpen = focused && !sugDismissed && suggestions.length > 0;
  const applySuggestion = (s: { insert: string }) => {
    const head = p.draft.slice(0, p.draft.length - lastToken.length);
    p.onDraftChange(head + s.insert);
    setSugIdx(0);
    setSugDismissed(true);
  };

  const applyChip = () => {
    const err = traceChipValueError(value);
    if (err) {
      setAddError(err);
      return;
    }
    // 同一字段只保留一条：后端是单值 AND，同字段两值等于空结果。
    p.onChipsChange([...p.chips.filter(c => c.field !== field), { field, value: value.trim() }]);
    setAdding(false);
    setValue('');
    setAddError(null);
  };

  // 根容器不挂 .sg-toolbar：它是横向 display:flex + align-items:center，会把下面两行变成
  // 两行结构（对齐 SigNoz/日志页的密度）：
  //   行 1：时间范围 · 搜索框（36px，带放大镜与清空）· 运行 · 刷新 · 视图切换
  //   行 2：快捷筛选 · 已生效 chips · 添加筛选 · 清除 · 全文提示
  // 之前的写法把输入框和视图/刷新/快捷混在同一个 flex-wrap 里，输入框被挤成 32px 高，
  // 而且「+ 筛选」会单独掉到第三行（1280 宽下实测）。
  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-b border-line bg-surface px-4 py-2">
      <div className="flex items-center gap-2">
        <span
          className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-ctl border border-line-2 bg-surface px-2.5 text-note text-t2"
          title={p.rangeDetail}
        >
          <span className="text-t3">时间范围</span>
          <span className="max-w-[220px] truncate font-medium text-t1">{p.rangeLabel}</span>
          {p.pinned ? (
            <button
              type="button"
              onClick={p.onClearPin}
              className="sg-link rounded-ctl px-1 text-note text-primary hover:bg-surface-2"
              title="清除固定区间，改为跟随顶栏时间窗"
            >
              跟随顶栏
            </button>
          ) : null}
        </span>

        {/* 搜索范围：原生 select（与顶栏环境/命名空间选择器一致）。切换只改 placeholder 与
            提交时的语义，不重跑查询 —— 与「回车/运行才查」保持一致。 */}
        <span className="shrink-0" title={scopeMeta?.hint}>
          <select
            value={scope}
            onChange={e => {
              const next = TRACE_SEARCH_SCOPES.find(s => s.id === e.target.value);
              if (next) p.onScopeChange?.(next.id);
            }}
            aria-label="搜索范围"
            data-testid="traces-search-scope"
            className="h-9 w-[86px] cursor-pointer rounded-ctl border border-line-2 bg-surface pl-2 text-note text-t1 hover:border-primary"
          >
            {TRACE_SEARCH_SCOPES.map(s => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </span>

        <div className="relative flex min-w-0 flex-1 items-center">
          <Search className="pointer-events-none absolute left-2.5 h-4 w-4 text-t3" aria-hidden />
          <Textarea
            ref={p.inputRef}
            rows={1}
            value={p.draft}
            onChange={e => {
              setFocused(true);
              setSugDismissed(false);
              p.onDraftChange(e.target.value);
            }}
            onFocus={() => {
              setFocused(true);
              setSugDismissed(false);
            }}
            onBlur={() => setFocused(false)}
            onKeyDown={e => {
              if (sugOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                e.preventDefault();
                const n = suggestions.length;
                setSugIdx(i => (e.key === 'ArrowDown' ? (i + 1) % n : (i - 1 + n) % n));
                return;
              }
              if (sugOpen && e.key === 'Tab') {
                // Tab 补全；Enter 永远是「运行查询」（Langfuse/SigNoz 都是回车执行，
                // 让 Enter 先补全会让用户按习惯回车却只补了个半截条件，看起来像没反应）。
                e.preventDefault();
                applySuggestion(suggestions[Math.min(sugIdx, suggestions.length - 1)]);
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                p.onCommit();
              } else if (e.key === 'Escape') {
                if (sugOpen) { setSugDismissed(true); setSugIdx(0); e.preventDefault(); e.stopPropagation(); return; }
                e.currentTarget.blur();
              }
            }}
            spellCheck={false}
            aria-label="过滤表达式"
            aria-invalid={!!p.parseError}
            data-testid="traces-filter-input"
            placeholder={
              scope === 'all' ? scopePlaceholder(scope) : `（范围：${scopeMeta?.label ?? scope}）${scopePlaceholder(scope)}`
            }
            title="字段:值 用空格组合；比较符写 >1000 / <2s；* 表示包含；回车运行，Shift+回车换行"
            className="h-9 min-h-0 w-full resize-none overflow-hidden rounded-ctl border border-line-2 bg-surface py-2 pl-8 pr-8 font-mono text-[13px] leading-5"
          />
          {p.draft ? (
            <button
              type="button"
              aria-label="清空输入"
              title="清空输入（不改变已生效的查询）"
              data-testid="traces-input-clear"
              className="absolute right-1.5 flex h-6 w-6 appearance-none items-center justify-center rounded-full border-0 bg-transparent p-0 text-t3 hover:bg-surface-2 hover:text-t1"
              onClick={() => p.onDraftChange('')}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          ) : null}
          {sugOpen ? (
            <ul className="sg-suggest absolute left-0 top-full z-30" role="listbox" data-testid="traces-suggest">
              {sugValueLabel ? (
                <li className="sg-suggest-head" aria-hidden="true">
                  <span>当前结果里的{sugValueLabel}取值</span>
                  <span>Tab 补全</span>
                </li>
              ) : null}
              {suggestions.map((s, i) => (
                <li key={s.insert}>
                  <button type="button" role="option" aria-selected={i === sugIdx}
                    data-testid="traces-suggest-item"
                    className={'sg-suggest-item' + (i === sugIdx ? ' on' : '')}
                    onMouseDown={ev => { ev.preventDefault(); applySuggestion(s); }}>
                    <span className="font-mono">{s.insert}</span>
                    {s.hint ? <span className="sg-suggest-hint">{s.hint}</span> : null}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>

        <Button onClick={p.onCommit} data-testid="traces-run" title="运行查询（Enter）"
          className="sg-btn h-9 shrink-0 gap-1 px-3">
          <Play className="h-3.5 w-3.5" />
          运行
        </Button>

        <Button
          variant="outline"
          size="icon"
          className="sg-btn h-9 w-9 shrink-0"
          onClick={p.onRefresh}
          title="重新查询（视图与时间范围不变）"
          aria-label="刷新"
          data-testid="traces-refresh"
        >
          <RefreshCw className={'h-4 w-4 ' + (p.loading ? 'animate-spin' : '')} />
        </Button>

        {/* 实时跟随（J1）：走的是同一条 runTick 路径，只是由页面每 3s 推一次。
            固定区间不滚动，重跑同一段已过去的时间窗没意义 —— 那种情况下开关禁用（页面也不起定时器）。 */}
        <span className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="traces-live"
            aria-pressed={p.live}
            disabled={p.liveDisabled}
            onClick={() => p.onLiveChange(!p.live)}
            title={
              p.liveDisabled
                ? '固定区间不能实时跟随（绝对区间不滚动）；点时间范围旁的「跟随顶栏」后可用'
                : p.live
                  ? `正在每 ${LIVE_TAIL_MS / 1000}s 重跑当前查询；切到后台标签页或正在输入时自动暂停`
                  : `每 ${LIVE_TAIL_MS / 1000}s 自动重跑当前查询，窗口跟着「最近 N 分钟」滚动`
            }
            className={
              'inline-flex shrink-0 items-center rounded-ctl border px-2 py-[3px] text-note ' +
              (p.live ? 'border-primary bg-surface-2 font-semibold text-primary' : 'border-line-2 text-t1 hover:bg-surface-2') +
              ' disabled:cursor-not-allowed disabled:opacity-50'
            }
          >
            实时跟随
          </button>
          <span className="text-[11px] text-t3" data-testid="traces-live-hint">
            每 {LIVE_TAIL_MS / 1000}s
          </span>
        </span>

        <div role="tablist" aria-label="链路视图" className="ml-1 flex shrink-0 items-center gap-1">
          {TRACE_PANELS.map(item => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={p.panel === item.id}
              data-testid={`traces-panel-${item.id}`}
              title={item.hint}
              onClick={() => p.onPanelChange(item.id)}
              className={'sg-tab transition-colors ' + (p.panel === item.id ? 'on font-semibold' : '')}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-note" data-testid="traces-quick">
        <span className="text-t3">快捷</span>
        {QUICK_FILTERS.map(q => {
          const on = p.draft.includes(q.clause);
          return (
            <button key={q.id} type="button" title={q.title}
              data-testid={`traces-quick-${q.id}`}
              aria-pressed={on}
              onClick={() => p.onQuickFilter(q.clause)}
              className={'sg-chip-btn' + (on ? ' on' : '')}>
              {q.label}
            </button>
          );
        })}

        {p.chips.length ? <span className="mx-1 h-4 w-px bg-line" aria-hidden /> : null}
        {p.chips.map(c => (
          <span
            key={c.field}
            className="sg-chip inline-flex h-6 items-center gap-1 rounded-full border border-line-2 bg-surface-2 pl-2 pr-1 text-note"
            data-testid={`traces-chip-${c.field}`}
          >
            <span className="sg-mono text-t2">{c.field}</span>
            <span className="text-t3">:</span>
            <span className="max-w-[240px] truncate text-t1" title={c.value}>
              {c.value}
            </span>
            <button
              type="button"
              aria-label={`移除筛选 ${c.field}`}
              disabled={!p.chipsEditable}
              title={p.chipsEditable ? '移除该条件' : '表达式含 chips 表示不了的部分，改表达式后再用 chips'}
              className="flex h-4 w-4 appearance-none items-center justify-center rounded-full border-0 bg-transparent p-0 text-t3 hover:bg-line hover:text-t1 disabled:cursor-not-allowed disabled:opacity-40"
              onClick={() => p.onChipsChange(p.chips.filter(x => x.field !== c.field))}
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}

        <Popover open={adding} onOpenChange={setAdding}>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="sg-btn h-6 gap-1 px-2 text-note"
              data-testid="traces-add-filter"
              disabled={!p.chipsEditable}
              title={p.chipsEditable ? '添加筛选条件' : '表达式含 chips 表示不了的部分（否定/OR/比较符），请先把它改成 field:value'}
            >
              <Plus className="h-3 w-3" />
              筛选
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-80">
            <div className="flex flex-col gap-2">
              <div className="text-note font-medium text-t1">添加筛选条件</div>
              <Select
                value={field}
                onValueChange={v => {
                  if (!isTraceChipField(v)) return;
                  setField(v);
                  setValue('');
                  setAddError(null);
                }}
              >
                <SelectTrigger className="h-7 text-note">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TRACE_CHIP_FIELDS.map(f => (
                    <SelectItem key={f} value={f}>
                      {f}（{TRACE_CHIP_FIELD_LABEL[f]}）
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Input
                autoFocus
                value={value}
                list={`trace-values-${field}`}
                onChange={e => {
                  setValue(e.target.value);
                  setAddError(null);
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    applyChip();
                  }
                }}
                placeholder="取值"
                className="h-7 text-note"
              />
              <datalist id={`trace-values-${field}`}>
                {(p.valueSuggestions[field] ?? []).map(v => (
                  <option key={v} value={v} />
                ))}
              </datalist>
              {addError ? <div className="text-note text-bad">{addError}</div> : null}
              <div className="flex items-center justify-between gap-2">
                <span className="text-note text-t3">只支持等值（field:value）；比较符请直接写表达式</span>
                <Button size="sm" onClick={applyChip}>
                  添加
                </Button>
              </div>
            </div>
          </PopoverContent>
        </Popover>

        {p.chips.length ? (
          <button
            type="button"
            className="sg-link text-note text-primary hover:underline disabled:cursor-not-allowed disabled:opacity-40"
            disabled={!p.chipsEditable}
            onClick={() => p.onChipsChange([])}
          >
            清除全部筛选
          </button>
        ) : null}

        <span className="ml-auto hidden text-t3 xl:inline">
          全文搜索直接输入关键词（例如 <span className="font-mono">退款</span>，会搜链路名与输入/输出）
        </span>
      </div>

      {p.parseError || p.serverError ? (
        <div className="flex items-center gap-2 text-note text-bad" role="alert" data-testid="traces-filter-error">
          <span>{p.parseError ? `表达式无法使用：${p.parseError}` : `查询未执行：${p.serverError}`}</span>
          <span className="text-t3">（结果仍为上一次成功的查询）</span>
        </div>
      ) : null}
    </div>
  );
}
