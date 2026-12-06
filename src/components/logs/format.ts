// 日志行的展示口径：时间精度、severity 语义色、resource/attributes 取值。
// 同一个概念只在这一个文件里定义一次，列表 / 表格 / 图表 / 抽屉共用，
// 避免「列表里 INFO 是灰的、抽屉里是蓝的」这种同物不同色的漂移。
import type { LogColumn, LogRecord } from '../../data/logs';

const p2 = (n: number) => String(n).padStart(2, '0');

/** 日志需要毫秒：同一秒内的多条日志顺序是排查的关键（`HH:MM:SS.mmm`）。 */
export function logTime(ms: number): string {
  const d = new Date(ms);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

/** 颜色取自 SigNoz 的 severity 语义映射（error 红 / warn 黄 / info 蓝 / debug 青）。 */
const SEVERITY_COLOR: Record<string, string> = {
  TRACE: '#40c565',
  DEBUG: '#0b7285',
  INFO: '#006cc2',
  WARN: '#f99d00',
  ERROR: '#ec354b',
  FATAL: '#b5179e',
};

export function severityColor(severity: string): string {
  return SEVERITY_COLOR[severity.toUpperCase()] ?? 'var(--t3)';
}

export type SeverityTone = 'bad' | 'warn' | 'default' | 'muted';

export function severityTone(severity: string): SeverityTone {
  switch (severity.toUpperCase()) {
    case 'ERROR':
    case 'FATAL':
      return 'bad';
    case 'WARN':
      return 'warn';
    case 'INFO':
      return 'default';
    default:
      return 'muted';
  }
}

export function serviceOf(r: LogRecord): string {
  return r.resource?.service ?? '';
}

export function hostOf(r: LogRecord): string {
  return r.resource?.host ?? '';
}

export function podOf(r: LogRecord): string {
  return r.resource?.pod ?? '';
}

/** status_code 列：后端把 HTTP 状态码放在属性里（http.status_code），没有就留空。 */
export function statusCodeOf(r: LogRecord): string {
  const v = r.attributes?.['http.status_code'] ?? r.attributes?.status_code;
  return v === undefined || v === null ? '' : String(v);
}

/**
 * 列的取值口径：表格单元格与 CSV 导出必须逐字一致，否则导出的文件和页面看到的两套数。
 * 图片/可点击元素之外一律返回纯文本（CSV 只需要文本）。
 */
export function logColumnText(col: LogColumn, r: LogRecord): string {
  switch (col) {
    case 'time':
      return logTime(r.timestamp_ms);
    case 'severity':
      return r.severity;
    case 'service':
      return serviceOf(r);
    case 'host':
      return hostOf(r);
    case 'pod':
      return podOf(r);
    case 'status_code':
      return statusCodeOf(r);
    case 'body':
      return r.body;
  }
}

/** 属性值可能是 string / number / bool / 嵌套对象，统一成可读文本。 */
export function formatAttr(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v === null || v === undefined) return '—';
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** 键值分组按 key 排序后输出：属性表不该因 JSON 顺序而在两次请求间跳动。 */
export function attrEntries(v: Record<string, unknown> | undefined): [string, unknown][] {
  if (!v) return [];
  return Object.entries(v).sort(([a], [b]) => a.localeCompare(b));
}
