// 结构化筛选器：把「字段 ▾ 运算符 ▾ 值」翻译成链路页已有的查询 DSL。
// 不引入新的查询语义：生成的字符串与手输的完全等价
// （field:value / -field:value / (… OR …) / 引号短语），
// 所以查询解析与导出 CSV 这两条路径都不用改。
import { useId, useMemo, useState } from 'react';
import { Select } from '../ui';

/** 运算符只用三种：包含(=)、不等于(-)、或(OR)。现有 DSL 里分别对应
 *  field:value、-field:value、同字段括号 OR（会被后端折成 IN 列表）。 */
export type FilterOp = 'eq' | 'neq' | 'or';

export interface FilterRule {
  field: string;
  op: FilterOp;
  value: string;
}

const OPS: [FilterOp, string][] = [
  ['eq', '包含 ='],
  ['neq', '不等于 -'],
  ['or', '或 OR（逗号分隔多个值）'],
];

/** key 直接就是生成的 DSL 字段名 —— 与 server/internal/query/parser.go 的
 *  canonical() 对得上；写错会退化成全文检索，所以这里不允许自由输入字段。 */
const FIELDS: { key: string; label: string }[] = [
  { key: 'service', label: '服务 service' },
  { key: 'ml_app', label: '应用 ml_app' },
  { key: 'agent', label: 'Agent agent' },
  { key: 'model', label: '模型 model' },
  { key: 'status', label: '状态 status' },
  { key: 'kind', label: '类型 kind' },
  { key: 'namespace', label: '命名空间 namespace' },
  { key: 'env', label: '环境 env' },
  // 查询语言的会话字段叫 session（session_id:… 会被当成全文检索，所以不生成它）
  { key: 'session', label: '会话 session_id' },
  { key: 'provider', label: '供应商 provider' },
  { key: 'tool', label: '工具 tool' },
];

const FIELD_OPTS: [string, string][] = FIELDS.map(f => [f.key, f.label]);

const SUGGEST: Record<string, string[]> = {
  status: ['error', 'ok', 'unset'],
  kind: ['llm', 'tool', 'agent', 'chain', 'retriever', 'embedding'],
  provider: ['openai', 'anthropic', 'azure', 'bedrock', 'ollama'],
};

/** 值里有空格/括号/引号就必须用引号短语包起来，否则词法器会把它切成多个词。 */
function quote(v: string): string {
  const s = v.trim();
  if (!s) return '';
  if (!/[\s()"\\]/.test(s)) return s;
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/** 单条规则 → DSL 片段；值留空则不产生任何片段（不生成 field: 这种非法条件）。 */
export function ruleToDsl(rule: FilterRule): string {
  if (!rule.value.trim()) return '';
  if (rule.op === 'neq') return `-${rule.field}:${quote(rule.value)}`;
  if (rule.op === 'or') {
    const vals = rule.value.split(/[,，;；]/).map(v => v.trim()).filter(Boolean);
    if (vals.length <= 1) return vals.length ? `${rule.field}:${quote(vals[0])}` : '';
    return `(${vals.map(v => `${rule.field}:${quote(v)}`).join(' OR ')})`;
  }
  return `${rule.field}:${quote(rule.value)}`;
}

/** 多行之间是 AND（DSL 里就是空格分隔）。 */
export function rulesToDsl(rules: FilterRule[]): string {
  return rules.map(ruleToDsl).filter(Boolean).join(' ');
}

export default function StructuredFilter({ onApply, onCancel }: {
  onApply: (expr: string) => void;
  onCancel?: () => void;
}) {
  const [rules, setRules] = useState<FilterRule[]>([{ field: 'service', op: 'eq', value: '' }]);
  const listId = useId();
  const dsl = useMemo(() => rulesToDsl(rules), [rules]);

  const patch = (i: number, next: Partial<FilterRule>) =>
    setRules(rs => rs.map((r, idx) => (idx === i ? { ...r, ...next } : r)));

  return (
    <div className="stack" style={{ gap: 10 }}>
      <div className="dim" style={{ fontSize: 12 }}>
        每行一个条件，行与行之间是「且」（AND）；运算符「或」用逗号分隔多个值，会生成同字段的括号 OR。
      </div>
      {rules.map((r, i) => (
        <div key={i} className="row" style={{ gap: 6, alignItems: 'center' }}>
          <span className="dim mono" style={{ fontSize: 11, width: 18 }}>{i + 1}</span>
          <Select value={r.field} onChange={v => patch(i, { field: v })} options={FIELD_OPTS} />
          <Select value={r.op} onChange={v => patch(i, { op: v as FilterOp })} options={OPS} />
          <input className="input mono" list={`${listId}-${r.field}`} value={r.value}
            placeholder={r.op === 'or' ? 'a, b, c' : (SUGGEST[r.field]?.[0] ?? '值')}
            onChange={e => patch(i, { value: e.target.value })} />
          <datalist id={`${listId}-${r.field}`}>
            {(SUGGEST[r.field] ?? []).map(v => <option key={v} value={v} />)}
          </datalist>
          <button className="btn btn-ghost" style={{ height: 26 }}
            title="删除这一行" disabled={rules.length === 1}
            onClick={() => setRules(rs => rs.filter((_, idx) => idx !== i))}>✕</button>
        </div>
      ))}
      <div className="row" style={{ gap: 6, alignItems: 'center' }}>
        <button className="btn btn-ghost" style={{ height: 26 }}
          onClick={() => setRules(rs => [...rs, { field: 'model', op: 'eq', value: '' }])}>+ 加一行</button>
        <button className="btn btn-ghost" style={{ height: 26 }} onClick={() => setRules([{ field: 'service', op: 'eq', value: '' }])}>重置</button>
      </div>

      <div className="field">
        <div className="field-label">生成的查询<span className="field-hint">与手输的查询完全等价</span></div>
        <div className="mono" style={{ fontSize: 12, minHeight: 20, wordBreak: 'break-all' }}>
          {dsl || <span className="dim">（还没有填值的条件）</span>}
        </div>
      </div>

      <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
        {onCancel && <button className="btn" onClick={onCancel}>取消</button>}
        <button className="btn btn-primary" disabled={!dsl} onClick={() => onApply(dsl)}>应用</button>
      </div>
    </div>
  );
}
