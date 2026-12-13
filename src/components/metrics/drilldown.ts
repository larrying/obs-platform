// 图例下钻：指标序列只有标签维度（拿不到 trace/span），所以「查链路 / 查日志」都由标签折算成
// 目标页的筛选表达式。标签名 → 目标字段的对应关系只在这里定义一次，图例行只负责渲染。
//
// 两个目标页的筛选方言不同，这里不另发明语法，各用它们的唯一实现：
//   traces → components/traces/traceFilter.ts 的 chipsToTraceDsl（`field:value`，必要时双引号）
//   logs   → data/logs.ts 的 chipToDsl（`field='value'`，值里有单引号时改用双引号）
//
// 映射不到就返回 href=null（图例按钮置灰），绝不拼一个空 filter 跳过去：目标页会把空 filter
// 当成「查全部」，用户看到的是另一个问题的结果。
import { chipToDsl, chipValueError } from '../../data/logs';
import { chipsToTraceDsl, traceChipValueError } from '../traces/traceFilter';

export interface DrillRange {
  from: number;
  to: number;
}

export interface DrillLink {
  /** HashRouter 路径（不含 #），直接给 <Link to>；null = 无法下钻（按钮置灰）。 */
  href: string | null;
  /** 悬停说明：可下钻时是命中的标签与条件，不可下钻时是置灰原因。 */
  title: string;
}

/** 链路筛选认的标签，按优先级取第一个存在的：服务最具体，模型次之，供应商标识最后。 */
const TRACE_LABELS = ['service', 'model', 'gen_ai.namespace'] as const;
type TraceLabel = (typeof TRACE_LABELS)[number];

/** Prometheus 标签名不允许点号：OTel 的 `gen_ai.namespace` 落到指标上通常叫 `gen_ai_system`。 */
const TRACE_LABEL_ALIAS: Record<string, TraceLabel> = { gen_ai_namespace: 'gen_ai.namespace' };

function readLabel(labels: Record<string, string>, want: TraceLabel): string {
  if (labels[want]) return labels[want];
  for (const [name, value] of Object.entries(labels)) {
    if (value && TRACE_LABEL_ALIAS[name] === want) return value;
  }
  return '';
}

/**
 * 链路 DSL 的取值字面量规则只有一份（traceFilter.chipsToTraceDsl）：这里借它对 service 的
 * 取值拿「加了引号的字面量」，再换成 gen_ai.namespace——该字段在后端 traceFilterFields 里支持，
 * 但不在前端 chips 白名单，chipsToTraceDsl 的类型不接受它。
 */
function traceValue(value: string): string {
  return chipsToTraceDsl([{ field: 'service', value }]).slice('service:'.length);
}

/** 目标 URL：filter 必填；时间窗只在本页固定了 from/to 时才带（全局 ?win= 不重复带）。 */
function drillHref(path: string, filter: string, range?: DrillRange | null): string {
  const qs = new URLSearchParams({ filter });
  if (range) {
    qs.set('from', String(Math.round(range.from)));
    qs.set('to', String(Math.round(range.to)));
  }
  return `${path}?${qs.toString()}`;
}

const NO_LABELS_TRACE = '公式序列没有标签维度，无法映射成链路筛选（指标侧拿不到 trace 维度）';
const NO_LABELS_LOGS = '公式序列没有标签维度，无法映射成日志筛选';

export function traceDrill(labels: Record<string, string>, range?: DrillRange | null): DrillLink {
  for (const label of TRACE_LABELS) {
    const value = readLabel(labels, label);
    if (!value) continue;
    const bad = traceChipValueError(value);
    if (bad) return { href: null, title: `无法按 ${label} 查链路：${bad}` };
    const filter = label === 'gen_ai.namespace' ? `gen_ai.namespace:${traceValue(value)}` : chipsToTraceDsl([{ field: label, value }]);
    return { href: drillHref('/traces', filter, range), title: `查链路 · ${label}:${value}` };
  }
  return {
    href: null,
    title: Object.keys(labels).length === 0
      ? NO_LABELS_TRACE
      : '该序列的标签里没有 service / model / gen_ai.namespace：指标拿不到 trace 维度，无法映射成链路筛选',
  };
}

export function logsDrill(labels: Record<string, string>, range?: DrillRange | null): DrillLink {
  const service = readLabel(labels, 'service');
  if (!service) {
    return {
      href: null,
      title: Object.keys(labels).length === 0
        ? NO_LABELS_LOGS
        : '该序列没有 service 标签：日志 DSL 不支持按 model / 供应商过滤，无法映射成日志筛选',
    };
  }
  const bad = chipValueError(service);
  if (bad) return { href: null, title: `无法按 service 查日志：${bad}` };
  return {
    href: drillHref('/logs', chipToDsl({ field: 'service', op: '=', value: service }), range),
    title: `查日志 · service=${service}`,
  };
}
