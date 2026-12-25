// Table 视图：可配列 + 服务端排序。
//
// 两条硬约束（都在服务端契约里，不在这里兜）：
//   · 排序列必须是后端白名单 start_ms / duration_ms / cost_usd / span_count
//     （query_traces.go:traceFilter），所以只有这几列带排序图标；错误数/服务这类列
//     后端排序不支持，硬排只会「看着排了、下一页又乱」，宁可不给点。
//   · 排序由服务端做（order=<列>&dir=），前端绝不再排一次：前端排只能排当前这一页。
// 列显示/隐藏写进 URL ?cols=（可分享「看到同样的列」）。
import { useEffect, useRef, type ReactNode } from 'react';
import { Badge } from '@obs/ui';
import { ColumnChooser, ms, nf, serviceColor, ts, usd } from '../../ui';
import { TagChips } from '../tags/TagChips';
import { AskAI } from '../AskAI';
import { useTagBatch } from '../tags/useTags';
import type { TraceRow, TraceSortKey } from './traceQuery';
import { shortTraceId } from './TraceListView';
import { decodeDisplayText } from '../../lib/displayText';

import { traceDetailPath } from '../../lib/surfaceRoutes';
/** 渲染一行的上下文：标签是批量查来的（一个请求填满一列），逐行传入。 */
export interface TraceCellCtx {
  tags: Record<string, string[]>;
}

interface TraceColumn {
  key: string;
  label: string;
  /** 非空 = 后端支持按这一列排序。 */
  sort?: TraceSortKey;
  right?: boolean;
  render: (r: TraceRow, ctx: TraceCellCtx) => ReactNode;
}

const mono = (v: ReactNode) => <span className="sg-mono">{v}</span>;

// 每列的目标宽度（px）。表格是 auto layout，不给宽度时 14 列会被均分，
// 结果每格都是「llm-…」「22:…」。给了宽度后按内容伸缩，超宽时横向滚动。
const COL_W: Record<string, number> = {
  trace_id: 132, service: 140, name: 140, agent: 90, namespace: 120, env: 72,
  session_id: 100, status: 72, duration_ms: 72, span_count: 68, error_count: 50,
  models: 100, io: 240, user_id: 92, score: 92, cost_usd: 70, tokens: 80, start_ms: 104, tags: 150,
};
/** LLM 视图按 Langfuse 首屏信息密度压缩：1280 宽 + 展开筛选分面时 8 列仍不横滚裁切。 */
const LLM_COL_W: Record<string, number> = {
  // 1440 宽 + 展开侧栏时 8 列仍一屏放下；表头宽度按文字实宽留足（「Token 入/出」约 83px、「错误」约 42px），
  // 否则 1100 窄屏下表头被裁成「Token 入/」「错」。模型列从 78 加到 96，长模型名少截一点，完整名看 hover。
  start_ms: 88, name: 104, io: 140, duration_ms: 60, tokens: 92, cost_usd: 66, error_count: 46, models: 96,
};

export const TRACE_COLUMNS: TraceColumn[] = [
  {
    key: 'trace_id',
    label: '链路 ID',
    render: r => (
      <span className="sg-mono" title={r.trace_id}>
        …{shortTraceId(r.trace_id)}
      </span>
    ),
  },
  { key: 'service', label: '服务', render: r => <span style={{ color: serviceColor(r.service) }}>{r.service}</span> },
  { key: 'name', label: '入口 / 操作', render: r => <span className="sg-mono" title={r.name || undefined}>{r.name || '—'}</span> },
  // 人工标签：批量 GET /tags?target_type=trace&target_ids=… 一次填满这一列，
  // 空显示「—」。编辑走 TagEditor；行内不挂输入框（一屏几十行就是几十个）。
  { key: 'tags', label: '标签', render: (r, ctx) => <TagChips tags={ctx.tags[r.trace_id] ?? []} /> },
  { key: 'agent', label: '智能体', render: r => mono(r.agent || '—') },
  { key: 'namespace', label: '命名空间', render: r => mono(r.namespace || '—') },
  { key: 'env', label: '环境', render: r => mono(r.env || '—') },
  { key: 'session_id', label: '会话', render: r => mono(r.session_id ? `…${r.session_id.slice(-8)}` : '—') },
  { key: 'status', label: '状态', render: r => (r.status === 'ok' || !r.status ? <Badge variant="muted">ok</Badge> : <Badge variant="bad">{r.status}</Badge>) },
  { key: 'duration_ms', label: '耗时', right: true, sort: 'duration_ms', render: r => <span className="sg-num">{ms(r.duration_ms)}</span> },
  { key: 'span_count', label: 'Span', right: true, sort: 'span_count', render: r => <span className="sg-num">{nf(r.span_count)}</span> },
  {
    key: 'error_count',
    label: '错误',
    right: true,
    render: r => (r.error_count ? <span className="sg-num font-semibold text-bad">{r.error_count}</span> : <span className="sg-num text-t3">0</span>),
  },
  { key: 'models', label: '模型', render: r => {
    const text = r.models && r.models.length ? r.models.join('、') : '—';
    return <span className="sg-mono" title={text !== '—' ? text : undefined}>{text}</span>;
  } },
  // 输入/输出摘要是 LLM 列表的核心列（Langfuse TracesTable 的 input/output）：
  // 不看一眼 prompt 就得进瀑布，等于列表没有筛选价值。两行截断，hover 看全文。
  {
    key: 'io',
    label: '输入 / 输出',
    render: r => {
      const pin = r.preview_in ? decodeDisplayText(r.preview_in) : '';
      const pout = r.preview_out ? decodeDisplayText(r.preview_out) : '';
      return (
        <span className="sg-io" title={`输入：${pin || '—'}\n输出：${pout || '—'}`}>
          <span className="sg-io-in">{pin || '—'}</span>
          <span className="sg-io-out">{pout || '—'}</span>
        </span>
      );
    },
  },
  { key: 'user_id', label: '用户', render: r => mono(r.user_id || '—') },
  // 评分：显示"平均分 · N 条"；没有评分显示 —（不要显示 0 分，0 分和没评是两件事）
  {
    key: 'score',
    label: '评分',
    right: true,
    render: r => (r.score_n
      ? <span className="sg-num" title={`${r.score_n} 条评分，平均 ${(r.score_avg ?? 0).toFixed(2)}`}>
          {(r.score_avg ?? 0).toFixed(2)}<span className="text-t3"> · {r.score_n}</span>
        </span>
      : <span className="sg-num text-t3">—</span>),
  },
  { key: 'cost_usd', label: '成本', right: true, sort: 'cost_usd', render: r => <span className="sg-num">{r.cost_usd ? usd(r.cost_usd) : '—'}</span> },
  { key: 'tokens', label: 'Token 入/出', right: true, render: r => <span className="sg-num" title="输入 / 输出">{r.input_tokens || r.output_tokens ? `${nf(r.input_tokens)} / ${nf(r.output_tokens)}` : '—'}</span> },
  { key: 'start_ms', label: '开始', sort: 'start_ms', render: r => <span className="sg-mono sg-num">{ts(r.start_ms)}</span> },
];

export const TRACE_COL_KEYS = TRACE_COLUMNS.map(c => c.key);
/** APM 默认可见列：链路 ID / 服务 / 智能体 / 入口 / 耗时 / Span / 错误 / 开始。
 * LLM 视图使用 ApmTraceExplorer 里的 Langfuse 风格默认列（时间/名称/IO/耗时/Token/成本/错误/模型）。 */
export const DEFAULT_TRACE_COLS = ['trace_id', 'service', 'agent', 'name', 'duration_ms', 'span_count', 'error_count', 'start_ms'];

export function TraceTableView({
  rows,
  visible,
  onToggleColumn,
  sort,
  dir,
  onSortChange,
  onOpen,
  onPeek,
  selected,
  onToggleSelect,
  onToggleSelectAll,
  llm,
}: {
  rows: TraceRow[];
  visible: Set<string>;
  onToggleColumn: (key: string) => void;
  sort: TraceSortKey;
  dir: 'asc' | 'desc';
  onSortChange: (key: TraceSortKey) => void;
  onOpen: (row: TraceRow) => void;
  /** 单击行 = 先看右侧预览（Langfuse 的 peek）；不传则退化为直接打开详情。 */
  onPeek?: (row: TraceRow) => void;
  /** 多选（对齐 Langfuse 的 row selection）：用于批量加入标注队列。 */
  selected: Set<string>;
  onToggleSelect: (id: string) => void;
  onToggleSelectAll: (all: boolean) => void;
  /** LLM 视图：Ask AI 的链路深链使用 /llm/traces/:id，详情页导航归属 AI。 */
  llm?: boolean;
}) {
  
  // LLM 首屏顺序按可见集合插入顺序（Langfuse：时间 → 名称 → IO → …），
  // 普通 APM 保持 TRACE_COLUMNS 的固定顺序。
  const colMap = new Map(TRACE_COLUMNS.map(c => [c.key, c]));
  const cols = llm
    ? Array.from(visible).map(k => colMap.get(k)).filter((c): c is TraceColumn => !!c)
    : TRACE_COLUMNS.filter(c => visible.has(c.key));
  const hidden = new Set(TRACE_COL_KEYS.filter(k => !visible.has(k)));
  const widths = llm ? LLM_COL_W : COL_W;
  // 标签不在链路列表的返回体里（不重写 sqlite 的 ListTraces）：一屏一次批量查。
  const tags = useTagBatch('trace', rows.map(r => r.trace_id));
  const allSelected = rows.length > 0 && rows.every(r => selected.has(r.trace_id));
  const someSelected = rows.some(r => selected.has(r.trace_id)) && !allSelected;
  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (selectAllRef.current) selectAllRef.current.indeterminate = someSelected; }, [someSelected]);
  const toggleSort = (key: TraceSortKey) => onSortChange(key);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="traces-table">
      <div className="sg-toolbar shrink-0 text-note text-t3">
        <span className="ml-auto" />
        <ColumnChooser
          all={TRACE_COLUMNS.map(c => ({ key: c.key, label: c.label }))}
          hidden={hidden}
          onToggle={onToggleColumn}
          storageKey="traces:cols（URL ?cols= 为准）"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="tbl dense sg-table" data-testid="traces-table-grid"
          style={{ minWidth: 78 + cols.reduce((n, c) => n + (widths[c.key] ?? 110), 0) }}>
          <thead>
            <tr>
              <th className="sg-th" style={{ width: 38 }} title="选择全部">
                <label className="check-hit" title="选择全部">
                  <input ref={selectAllRef} type="checkbox" aria-label="选择全部链路" data-testid="traces-select-all"
                    checked={allSelected}
                    onChange={e => onToggleSelectAll(e.target.checked)} />
                </label>
              </th>
              {cols.map(c => {
                const on = c.sort === sort;
                return (
                  <th
                    key={c.key}
                    className={'sg-th' + (c.right ? ' sg-num' : '') + (c.sort ? ' sortable' : '')}
                    style={{ width: widths[c.key] ?? 110 }}
                    aria-sort={on && c.sort ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}
                    tabIndex={c.sort ? 0 : undefined}
                    data-testid={c.sort ? `traces-sort-${c.key}` : undefined}
                    title={c.sort ? `按${c.label}排序（服务端；点击或按 Enter）` : c.label}
                    onClick={c.sort ? () => toggleSort(c.sort as TraceSortKey) : undefined}
                    onKeyDown={c.sort ? e => {
                      if (e.key !== 'Enter' && e.key !== ' ') return;
                      e.preventDefault(); toggleSort(c.sort as TraceSortKey);
                    } : undefined}
                  >
                    {c.label}
                    {c.sort ? <span className="sort-ind">{on ? (dir === 'asc' ? '↑' : '↓') : '⇅'}</span> : null}
                  </th>
                );
              })}
              <th className="sg-th" style={{ width: 74 }} aria-label="操作" />
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr
                key={r.trace_id}
                className={'sg-row clickable' + (r.error_count ? ' t-bad' : '')}
                data-testid="traces-table-row"
                data-trace-id={r.trace_id}
                data-duration-ms={r.duration_ms}
                tabIndex={0}
                aria-label={`${r.trace_id}，Enter 预览，Shift+Enter 打开详情`}
                onClick={e => { if (e.target === e.currentTarget || !(e.target as HTMLElement).closest('a,button,input,select,textarea')) (onPeek ?? onOpen)(r); }}
                onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); if (e.shiftKey) onOpen(r); else (onPeek ?? onOpen)(r); } }}
                onDoubleClick={() => onOpen(r)}
                title={`${r.trace_id} · 点击预览，双击直接打开详情`}
              >
                <td className="sg-td" onClick={e => e.stopPropagation()}>
                  <label className="check-hit" title="选择这条链路">
                    <input type="checkbox" aria-label={`选择链路 ${r.trace_id}`}
                      data-testid="traces-row-select"
                      checked={selected.has(r.trace_id)}
                      onChange={() => onToggleSelect(r.trace_id)} />
                  </label>
                </td>
                {cols.map(c => (
                  <td key={c.key} className={'sg-td' + (c.right ? ' sg-num' : '')}>
                    {c.render(r, { tags })}
                  </td>
                ))}
                <td className="sg-td trace-ask-cell" onClick={e => e.stopPropagation()}>
                  <span className="trace-ask-ai">
                    <AskAI compact label="问 AI"
                      prompt={`这条链路（${r.service} ${r.name || ''}，${Math.round(r.duration_ms)}ms，${r.error_count} 个错误）卡在哪一步？根因是什么？`}
                      entity={{ kind: 'trace', label: r.trace_id, to: `#${traceDetailPath(llm ? 'llm' : 'apm', r.trace_id)}` }} />
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
