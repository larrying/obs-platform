// span 详情侧栏的 tab 条：对齐 SigNoz TraceDetail 的 Span Details 四块
// （Overview / Attributes / Events / Linked Spans），后面跟两件我们自己的 LLM 能力
// （输入输出 / 评分）——对齐不删功能，所以它们是第 5、6 个 tab。
//
// tab 的 key 同时是 URL ?spanTab= 的取值（刷新后停在同一个 tab，链接可分享）。
// 默认 tab 由页面决定（APM=概览，LLM=输入/输出）；等于默认时不写进 URL，保持链接干净。
export type SpanTabKey = 'overview' | 'attributes' | 'events' | 'links' | 'io' | 'sc' | 'comments';

const SPAN_TABS: [SpanTabKey, string][] = [
  ['overview', '概览'],
  ['attributes', '属性'],
  ['events', '事件'],
  ['links', '关联 span'],
  ['io', '输入/输出'],
  ['sc', '评分'],
  ['comments', '评论'],
];

const SPAN_TAB_KEYS: SpanTabKey[] = SPAN_TABS.map(([k]) => k);

/** URL 里只认这一个合法集合；旧链接/手改的 ?spanTab= 一律回落到概览，不报错也不白屏。 */
export function parseSpanTab(v: string | null | undefined): SpanTabKey {
  return SPAN_TAB_KEYS.includes(v as SpanTabKey) ? (v as SpanTabKey) : 'overview';
}

/**
 * 与原 TabRow 同一套 .tabs/.tab 样式，差别只有两处：
 * 每个 tab 带 data-testid=span-tab-<key>，以及事件/评分的条数徽标。
 */
export function SpanTabRow({ value, counts, onChange }: {
  value: SpanTabKey;
  counts?: Partial<Record<SpanTabKey, number>>;
  onChange: (k: SpanTabKey) => void;
}) {
  return (
    <div className="tabs">
      {SPAN_TABS.map(([k, label]) => {
        const n = counts?.[k];
        return (
          <button key={k} className={'tab' + (k === value ? ' on' : '')} data-testid={'span-tab-' + k} onClick={() => onChange(k)}>
            {label}{n !== undefined && <span className="count">{n}</span>}
          </button>
        );
      })}
    </div>
  );
}
