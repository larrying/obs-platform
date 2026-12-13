// Attributes tab：span.attributes 按语义前缀分组（与 SigNoz Span Details 的 Attributes 面板
// 一致：http.* / db.* / gen_ai.* / rpc.* 各自成块，其余归「其它」），每行 key + value。
//
// 值的渲染复用 ui.tsx 的 JsonTree：>2000 字符自动截断、点击展开；点标量值走 onValueClick
// （页面里的语义仍是「复制」，Alt+点击变成一次链路查询）。
import { Empty, JsonTree, toast } from '../../../ui';
import { copyText } from '../../../lib/clipboard';

const PREFIX_GROUPS: { key: string; label: string; prefix: string }[] = [
  { key: 'http', label: 'http.*', prefix: 'http.' },
  { key: 'db', label: 'db.*', prefix: 'db.' },
  { key: 'gen_ai', label: 'gen_ai.*', prefix: 'gen_ai.' },
  { key: 'rpc', label: 'rpc.*', prefix: 'rpc.' },
];
const OTHER_KEY = 'other';
const OTHER_LABEL = '其它';

export interface AttrGroup {
  key: string;
  label: string;
  rows: [string, unknown][];
}

/** 分组顺序固定（http → db → gen_ai → rpc → 其它），空组不出现；组内按 key 排序。 */
export function groupSpanAttributes(attrs: Record<string, unknown>): AttrGroup[] {
  const buckets = new Map<string, [string, unknown][]>();
  for (const g of PREFIX_GROUPS) buckets.set(g.key, []);
  buckets.set(OTHER_KEY, []);

  for (const [k, v] of Object.entries(attrs)) {
    const hit = PREFIX_GROUPS.find(g => k.startsWith(g.prefix));
    buckets.get(hit ? hit.key : OTHER_KEY)!.push([k, v]);
  }

  const groups: AttrGroup[] = [];
  for (const g of [...PREFIX_GROUPS, { key: OTHER_KEY, label: OTHER_LABEL, prefix: '' }]) {
    const rows = buckets.get(g.key)!.sort((a, b) => a[0].localeCompare(b[0]));
    if (rows.length) groups.push({ key: g.key, label: g.label, rows });
  }
  return groups;
}

export function SpanAttributes({ attrs, synthesized = false, onValueClick }: {
  attrs: Record<string, unknown>;
  /** true = 这段 span 没上报 attributes，attrs 是页面用核心字段拼出的等价视图 */
  synthesized?: boolean;
  onValueClick?: (key: string, value: unknown, ev: { altKey: boolean }) => void;
}) {
  const groups = groupSpanAttributes(attrs);
  const total = Object.keys(attrs).length;

  const copyAll = () => {
    void copyText(JSON.stringify(attrs, null, 2)).then(ok =>
      toast(ok ? `已复制 ${total} 条属性 JSON` : '复制失败：请手动选中属性 JSON'));
  };

  return (
    <div data-testid="span-attrs" style={{ maxHeight: 360, overflow: 'auto' }}>
      <div className="row" style={{ gap: 8, marginBottom: 8, alignItems: 'center' }}>
        <span className="dim" style={{ fontSize: 12 }}>{total} 条属性 · 按前缀分组</span>
        <span style={{ flex: 1 }} />
        <button className="btn btn-ghost" style={{ height: 24 }} title="复制全部属性为 JSON" onClick={copyAll}>
          复制 JSON
        </button>
      </div>
      {synthesized && total > 0 && (
        <div className="dim" style={{ fontSize: 11.5, marginBottom: 8 }}>这段 span 没有上报 attributes，下面是核心字段拼出的等价视图。</div>
      )}
      {total === 0 ? (
        <Empty main="这段 span 没有属性" why="OTLP 的 span attributes 为空：SDK 没有设置，或采集时被过滤" />
      ) : groups.map(g => (
        <section key={g.key} style={{ marginBottom: 10 }}>
          <div className="row" style={{ gap: 6, marginBottom: 4, alignItems: 'baseline' }}>
            <b className="mono" style={{ fontSize: 11.5 }}>{g.label}</b>
            <span className="dim" style={{ fontSize: 11.5 }}>{g.rows.length}</span>
          </div>
          {g.rows.map(([k, v]) => (
            <div key={k} style={{ display: 'grid', gridTemplateColumns: 'minmax(150px, 220px) 1fr', gap: '2px 12px', alignItems: 'start' }}>
              <span className="mono dim" style={{ wordBreak: 'break-all' }}>{k}</span>
              <JsonTree data={v} onValueClick={onValueClick} />
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}
