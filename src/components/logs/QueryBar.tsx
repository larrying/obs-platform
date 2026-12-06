// P1 查询条：`[时间范围芯片] [chips 输入] [运行] [视图切换] [刷新]`
//
// 照搬 SigNoz LogsExplorer 的部分：一个表达式编辑器 + 回车才提交 + chips ⇄ DSL 双向；
// 我们的改造：字段只开放后端真正会解释的 severity / service / body（其余字段在下拉里
// 明示「暂不支持过滤」，不让用户发出一个数字对不上的查询）。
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
  CHIP_FIELDS,
  FIELD_OPS,
  chipValueError,
  isChipField,
  type ChipField,
  type ChipOp,
  type FilterChip,
  type LogField,
} from '../../data/logs';
import type { ApiFailure } from './useLogQuery';

export type LogPanel = 'list' | 'table' | 'chart' | 'live';

export const LOG_PANELS: { id: LogPanel; label: string; hint: string }[] = [
  { id: 'list', label: '列表', hint: '原始日志行（行点击打开右侧详情）' },
  { id: 'table', label: '表格', hint: '列格式明细，便于横向比对字段' },
  { id: 'chart', label: '图表', hint: '按 severity 堆叠的时间序列（点柱可下钻时间）' },
  { id: 'live', label: 'Live', hint: '每秒轮询追加新日志；滚离顶部自动暂停' },
];

const OP_LABEL: Record<ChipOp, string> = { '=': '=', CONTAINS: '包含' };

export interface QueryBarProps {
  draft: string;
  parseError: string | null;
  onDraftChange: (v: string) => void;
  onCommit: () => void;
  chips: FilterChip[];
  onChipsChange: (chips: FilterChip[]) => void;
  fields: LogField[];
  fieldsError: ApiFailure | null;
  onRetryFields: () => void;
  valueSuggestions: Partial<Record<ChipField, string[]>>;
  panel: LogPanel;
  onPanelChange: (p: LogPanel) => void;
  rangeLabel: string;
  rangeDetail: string;
  pinned: boolean;
  onClearPin: () => void;
  loading: boolean;
  onRefresh: () => void;
  onOpenHelp: () => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}

export function QueryBar(p: QueryBarProps) {
  const [adding, setAdding] = useState(false);
  const [field, setField] = useState<ChipField>('severity');
  const [op, setOp] = useState<ChipOp>('=');
  const [value, setValue] = useState('');
  const [addError, setAddError] = useState<string | null>(null);

  const applyChip = () => {
    const err = chipValueError(value);
    if (err) {
      setAddError(err);
      return;
    }
    const next: FilterChip = { field, op, value: value.trim() };
    // 同一字段只能有一条：后端只解释单值 AND，重复字段会静默丢掉前面的条件。
    p.onChipsChange([...p.chips.filter(c => c.field !== field), next]);
    setAdding(false);
    setValue('');
    setAddError(null);
  };

  const fieldList: LogField[] = p.fields.length
    ? p.fields
    : CHIP_FIELDS.map(name => ({ name, type: 'string' }));
  const unsupported = fieldList.filter(f => !isChipField(f.name));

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
              className="rounded-ctl px-1 text-note text-primary hover:bg-surface-2"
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
              data-testid="logs-filter-input"
              placeholder="severity='ERROR' AND service='api-gateway' AND body CONTAINS 'timeout'（回车运行，Shift+回车换行）"
              className="h-ctl min-h-0 resize-none py-1.5 font-mono text-note"
            />
            <Button
              onClick={p.onCommit}
              data-testid="logs-run"
              title="运行查询（Enter）"
              className="h-ctl gap-1 px-3"
            >
              <Play className="h-3.5 w-3.5" />
              运行
            </Button>
          </div>
          {p.parseError ? (
            <div className="flex items-center gap-2 text-note text-bad" role="alert" data-testid="logs-filter-error">
              <span>表达式无法使用：{p.parseError}</span>
              <span className="text-t3">（结果仍为上一次成功的查询）</span>
            </div>
          ) : (
            <div className="flex items-center gap-2 text-note text-t3">
              <Search className="h-3 w-3" />
              <span>回车提交；`/` 聚焦这里；chips 与表达式双向同步</span>
            </div>
          )}
        </div>

        <div
          role="tablist"
          aria-label="结果视图"
          className="inline-flex h-ctl items-center rounded-ctl border border-line-2 bg-surface p-0.5"
        >
          {LOG_PANELS.map(item => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={p.panel === item.id}
              data-testid={`logs-panel-${item.id}`}
              title={item.hint}
              onClick={() => p.onPanelChange(item.id)}
              className={
                'h-full rounded-[3px] px-2.5 text-note transition-colors ' +
                (p.panel === item.id ? 'bg-surface-2 font-semibold text-t1' : 'text-t2 hover:bg-surface-2 hover:text-t1')
              }
            >
              {item.label}
            </button>
          ))}
        </div>

        <Button
          variant="outline"
          size="icon"
          onClick={p.onRefresh}
          title="重新查询（视图与时间范围不变）"
          aria-label="刷新"
          data-testid="logs-refresh"
        >
          <RefreshCw className={'h-4 w-4 ' + (p.loading ? 'animate-spin' : '')} />
        </Button>
        <Button variant="ghost" size="icon" onClick={p.onOpenHelp} title="快捷键（?）" aria-label="快捷键">
          <span className="text-ctl font-semibold">?</span>
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {p.chips.map(c => (
          <span
            key={c.field}
            className="inline-flex h-6 items-center gap-1 rounded-full border border-line-2 bg-surface-2 pl-2 pr-1 text-note"
            data-testid={`logs-chip-${c.field}`}
          >
            <span className="font-mono text-t2">{c.field}</span>
            <span className="text-t3">{OP_LABEL[c.op]}</span>
            <span className="max-w-[240px] truncate text-t1" title={c.value}>
              {c.value}
            </span>
            <button
              type="button"
              aria-label={`移除筛选 ${c.field}`}
              className="flex h-4 w-4 items-center justify-center rounded-full text-t3 hover:bg-line hover:text-t1"
              onClick={() => p.onChipsChange(p.chips.filter(x => x.field !== c.field))}
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}

        <Popover open={adding} onOpenChange={setAdding}>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="sm" className="h-6 gap-1 px-2 text-note" data-testid="logs-add-filter">
              <Plus className="h-3 w-3" />
              筛选
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-80">
            <div className="flex flex-col gap-2">
              <div className="text-note font-medium text-t1">添加筛选条件</div>
              <div className="flex gap-1.5">
                <Select
                  value={field}
                  onValueChange={v => {
                    if (!isChipField(v)) return;
                    setField(v);
                    setOp(FIELD_OPS[v][0]);
                    setValue('');
                    setAddError(null);
                  }}
                >
                  <SelectTrigger className="h-7 text-note">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {fieldList.map(f => (
                      <SelectItem key={f.name} value={f.name} disabled={!isChipField(f.name)}>
                        {f.name}
                        {isChipField(f.name) ? '' : '（暂不支持过滤）'}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={op} onValueChange={v => setOp(v === 'CONTAINS' ? 'CONTAINS' : '=')}>
                  <SelectTrigger className="h-7 w-24 text-note">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {FIELD_OPS[field].map(o => (
                      <SelectItem key={o} value={o}>
                        {OP_LABEL[o]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Input
                autoFocus
                value={value}
                list={`log-values-${field}`}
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
                placeholder={field === 'body' ? '包含的文本，如 timeout' : '取值'}
                className="h-7 text-note"
              />
              <datalist id={`log-values-${field}`}>
                {(p.valueSuggestions[field] ?? []).map(v => (
                  <option key={v} value={v} />
                ))}
              </datalist>
              {addError ? <div className="text-note text-bad">{addError}</div> : null}
              <div className="flex items-center justify-between gap-2">
                <span className="text-note text-t3">
                  {field === 'body' ? 'body 只支持包含匹配' : `${field} 只支持等值匹配`}
                </span>
                <Button size="sm" onClick={applyChip}>
                  添加
                </Button>
              </div>
              {unsupported.length ? (
                <div className="border-t border-line pt-2 text-note text-t3">
                  {unsupported.map(f => f.name).join(' / ')} 暂不支持服务端过滤，只用于浏览。
                </div>
              ) : null}
              {p.fieldsError ? (
                <div className="flex items-center gap-2 text-note text-warn" role="status">
                  <span>字段字典获取失败（{p.fieldsError.status || '网络'}）：{p.fieldsError.message}</span>
                  <button type="button" className="text-primary" onClick={p.onRetryFields}>
                    重试
                  </button>
                </div>
              ) : null}
            </div>
          </PopoverContent>
        </Popover>

        {p.chips.length ? (
          <button
            type="button"
            className="ml-1 text-note text-primary hover:underline"
            onClick={() => p.onChipsChange([])}
          >
            清除全部筛选
          </button>
        ) : null}
      </div>
    </div>
  );
}
