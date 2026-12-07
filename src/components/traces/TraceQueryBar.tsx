// P1 查询条（链路版）：`[时间范围芯片] [表达式 + chips] [运行] [四视图切换] [刷新]`
//
// 与日志页同一条交互（docs/interaction-design.md P1）：回车才提交、非法表达式在输入框下方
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

export type TracePanel = 'list' | 'table' | 'timeseries' | 'flame';

export const TRACE_PANELS: { id: TracePanel; label: string; hint: string }[] = [
  { id: 'list', label: '列表', hint: '每条链路一张卡：服务·操作 / 耗时条 / span 数 / 错误 / 时间' },
  { id: 'table', label: '表格', hint: '可配列 + 服务端排序（点列头），列选择写进 URL ?cols=' },
  { id: 'timeseries', label: '时序', hint: '按 service/system/status 分组的耗时 p95 与条数，点桶下钻时间' },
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
  inputRef: RefObject<HTMLTextAreaElement | null>;
}

export function TraceQueryBar(p: TraceQueryBarProps) {
  const [adding, setAdding] = useState(false);
  const [field, setField] = useState<TraceChipField>('service');
  const [value, setValue] = useState('');
  const [addError, setAddError] = useState<string | null>(null);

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
  // 「按内容宽度居中」；查询条是纵向两行，行宽必须撑满。皮肤只挂在按钮/tab/chip/链接上。
  return (
    <div className="flex shrink-0 flex-col gap-2 border-b border-line bg-surface px-4 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className="inline-flex h-ctl items-center gap-1.5 rounded-ctl border border-line-2 bg-surface px-2.5 text-note text-t2"
          title={p.rangeDetail}
        >
          <span className="text-t3">时间范围</span>
          <span className="max-w-[280px] truncate font-medium text-t1">{p.rangeLabel}</span>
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

        <div className="flex min-w-[280px] flex-1 flex-col gap-1">
          <div className="flex items-center gap-1">
            <Textarea
              ref={p.inputRef}
              rows={1}
              value={p.draft}
              onChange={e => p.onDraftChange(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  p.onCommit();
                } else if (e.key === 'Escape') {
                  e.currentTarget.blur();
                }
              }}
              spellCheck={false}
              aria-label="过滤表达式"
              aria-invalid={!!p.parseError}
              data-testid="traces-filter-input"
              placeholder="service:api-gateway status:error duration:>2000（回车运行，Shift+回车换行）"
              className="h-ctl min-h-0 resize-none py-1.5 font-mono text-note"
            />
            <Button onClick={p.onCommit} data-testid="traces-run" title="运行查询（Enter）" className="sg-btn h-ctl gap-1 px-3">
              <Play className="h-3.5 w-3.5" />
              运行
            </Button>
          </div>
          {p.parseError || p.serverError ? (
            <div className="flex items-center gap-2 text-note text-bad" role="alert" data-testid="traces-filter-error">
              <span>{p.parseError ? `表达式无法使用：${p.parseError}` : `查询未执行：${p.serverError}`}</span>
              <span className="text-t3">（结果仍为上一次成功的查询）</span>
            </div>
          ) : (
            <div className="flex items-center gap-2 text-note text-t3">
              <Search className="h-3 w-3" />
              <span>回车提交；`/` 聚焦这里；写法 field:value，含空格用双引号</span>
            </div>
          )}
        </div>

        <div
          role="tablist"
          aria-label="链路视图"
          className="inline-flex items-center gap-1"
        >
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

        <Button
          variant="outline"
          size="icon"
          className="sg-btn"
          onClick={p.onRefresh}
          title="重新查询（视图与时间范围不变）"
          aria-label="刷新"
          data-testid="traces-refresh"
        >
          <RefreshCw className={'h-4 w-4 ' + (p.loading ? 'animate-spin' : '')} />
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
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
              className="flex h-4 w-4 items-center justify-center rounded-full text-t3 hover:bg-line hover:text-t1 disabled:cursor-not-allowed disabled:opacity-40"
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
            className="sg-link ml-1 text-note text-primary hover:underline disabled:cursor-not-allowed disabled:opacity-40"
            disabled={!p.chipsEditable}
            onClick={() => p.onChipsChange([])}
          >
            清除全部筛选
          </button>
        ) : null}
      </div>
    </div>
  );
}
