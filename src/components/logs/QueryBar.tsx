// P1 查询条（R4：单行 40px）：
//   `[时间范围] [表达式 32px] [chips] [运行] [四视图 tab] [刷新] [?]`
//
// 照搬 SigNoz LogsExplorer 的部分：一个表达式编辑器 + 回车才提交 + chips ⇄ DSL 双向；
// 我们的改造：字段只开放后端真正会解释的 severity / service / body（其余字段在下拉里
// 明示「暂不支持过滤」，不让用户发出一个数字对不上的查询）。
//
// 密度取舍（R4）：整条条件栏只有一行，没有副标题行、没有 chips 行；
// 非法表达式就地显示成输入框右侧的红 chip（不另开一行，也不清空上一次结果）。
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
import { CircleAlert, Play, Plus, RefreshCw, X } from 'lucide-react';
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

/**
 * 条件栏总高 40px = 内容 32px（表达式输入/时间芯片）+ 上下各 4px。
 * 几何用 inline style 钉死而不是 Tw 类：`.sg-toolbar` 是 sig.css 里不带 @layer 的普通样式，
 * 它的 flex-wrap / min-height / padding 会压过 utilities，inline 则反过来（且不依赖皮肤层当前取值），
 * 类名仍保留 `sg-toolbar`，皮肤契约不变。
 */
const CONDITION_BAR_H = 40;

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
    <div
      className="sg-toolbar shrink-0 border-b border-line bg-surface"
      style={{
        height: CONDITION_BAR_H,
        minHeight: CONDITION_BAR_H,
        padding: '0 12px',
        flexWrap: 'nowrap',
        rowGap: 0,
        gap: 8,
        alignItems: 'center',
        // 窄窗口下横向滚动（隐去滚动条），而不是把刷新按钮挤到容器外
        overflowX: 'auto',
        scrollbarWidth: 'none',
      }}
    >
      {/* 1) 时间范围芯片（32px 高，与其他控件同一水平中轴） */}
      <span
        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-ctl border border-line-2 bg-surface px-2 text-note text-t2"
        title={p.rangeDetail}
      >
        <span className="text-t3">时间范围</span>
        <span className="max-w-[150px] truncate font-medium text-t1">{p.rangeLabel}</span>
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

      {/* 2) 表达式输入（32px）+ 就地错误 chip */}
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
        className="h-ctl min-h-0 min-w-[180px] flex-1 resize-none px-2 py-0 font-mono text-note leading-[30px]"
      />
      {p.parseError ? (
        <span
          role="alert"
          data-testid="logs-filter-error"
          title={`表达式无法使用：${p.parseError}（结果仍为上一次成功的查询）`}
          className="inline-flex h-8 max-w-[240px] shrink-0 items-center gap-1 rounded-ctl border border-bad/50 bg-bad/10 px-2 text-note text-bad"
        >
          <CircleAlert className="h-3 w-3 shrink-0" />
          <span className="truncate">{p.parseError}</span>
        </span>
      ) : null}

      {/* 3) 运行 */}
      <Button
        onClick={p.onCommit}
        data-testid="logs-run"
        className="sg-btn shrink-0 gap-1"
        title="运行查询（Enter）"
      >
        <Play className="h-3.5 w-3.5" />
        运行
      </Button>

      {/* 生效中的 chips：与表达式同源，跟在输入框后面横向滚动，不再单独占一行 */}
      <div className="flex min-w-0 max-w-[340px] shrink items-center gap-1 overflow-x-auto [scrollbar-width:none]">
        {p.chips.map(c => (
          <span key={c.field} className="sg-chip shrink-0" data-testid={`logs-chip-${c.field}`}>
            <span className="font-mono text-t2">{c.field}</span>
            <span className="text-t3">{OP_LABEL[c.op]}</span>
            <span className="max-w-[120px] truncate text-t1" title={c.value}>
              {c.value}
            </span>
            <button
              type="button"
              aria-label={`移除筛选 ${c.field}`}
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-t3 hover:bg-line hover:text-t1"
              onClick={() => p.onChipsChange(p.chips.filter(x => x.field !== c.field))}
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}

        <Popover open={adding} onOpenChange={setAdding}>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="sm" className="sg-btn shrink-0 gap-1" data-testid="logs-add-filter">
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
            className="sg-link shrink-0 text-note text-primary hover:underline"
            onClick={() => p.onChipsChange([])}
          >
            清除
          </button>
        ) : null}
      </div>

      {/* 4) 四视图 tab：贴住条件栏底边（2px 品牌色下划线压在边框上） */}
      <div
        role="tablist"
        aria-label="结果视图"
        className="ml-auto inline-flex shrink-0 items-stretch gap-1 self-stretch"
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
            className={'sg-tab self-stretch transition-colors ' + (p.panel === item.id ? 'on font-semibold' : '')}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* 5) 刷新 + 快捷键 */}
      <Button
        variant="outline"
        size="icon"
        className="sg-btn shrink-0"
        onClick={p.onRefresh}
        title="重新查询（视图与时间范围不变）"
        aria-label="刷新"
        data-testid="logs-refresh"
      >
        <RefreshCw className={'h-4 w-4 ' + (p.loading ? 'animate-spin' : '')} />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="sg-btn shrink-0"
        onClick={p.onOpenHelp}
        title="快捷键（?）"
        aria-label="快捷键"
      >
        <span className="text-ctl font-semibold">?</span>
      </Button>
    </div>
  );
}
