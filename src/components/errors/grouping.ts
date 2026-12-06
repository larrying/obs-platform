// 错误分组表的列语义。
//
// GET /api/v1/problems 返回的是 store.Problem 全量（server/internal/store/store.go:Problem），
// 而 agentApi.ts 的 AProblem 只声明了早期列表页用到的子集。这里补上分组要用的两个真实字段
// （category / impacted），其余列全部落在已有字段上：绝不为了填满表格在前端造字段。
import type { AProblem } from '../../data/agentApi';

export interface AProblemRow extends AProblem {
  /** errors|slowdowns|resource|availability|quality —— analyzer 落库时写入 */
  category?: string;
  /** JSON []ImpactedEntity —— 问题的影响面实体列表 */
  impacted?: string;
}

export const CATEGORY_LABEL: Record<string, string> = {
  errors: '错误',
  slowdowns: '延迟',
  resource: '资源',
  availability: '可用性',
  quality: '质量',
};

/** 问题的类别（真实字段优先，老数据回落到证据 JSON 里的 category）。 */
export function categoryOf(p: AProblemRow): string {
  const c = (p.category ?? '').trim() || String(evidenceOf(p).category ?? '').trim();
  return c;
}

export function categoryLabelOf(p: AProblemRow): string {
  const c = categoryOf(p);
  if (!c) return '未分类';
  return CATEGORY_LABEL[c] ?? c;
}

/** analyzer 把上报的异常类型/消息写进证据 JSON：error_type / error_msg。 */
export function evidenceOf(p: AProblemRow): Record<string, unknown> {
  try {
    const v = JSON.parse(p.evidence ?? '{}') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export interface ErrorGroupMeta {
  /** 服务列显示名：聚合问题的 scope 是虚拟实体，不能当服务名写出来 */
  service: string;
  /** 异常类型：只有上报了 error_type 才算真类型，否则是问题类别（typeReported=false） */
  type: string;
  typeReported: boolean;
  /** 异常消息：优先上报的 error_msg，没有就回落到问题标题（messageReported=false） */
  message: string;
  messageReported: boolean;
  /** 影响面：问题自带的 impact 文案，没有就用受影响实体数，都没有就写「未评估」 */
  impact: string;
}

export function groupMetaOf(p: AProblemRow): ErrorGroupMeta {
  const ev = evidenceOf(p);
  const errType = String(ev.error_type ?? '').trim();
  const errMsg = String(ev.error_msg ?? '').trim();
  return {
    service: serviceNameOf(p),
    type: errType || categoryLabelOf(p),
    typeReported: !!errType,
    message: errMsg || p.title,
    messageReported: !!errMsg,
    impact: impactTextOf(p),
  };
}

export function serviceNameOf(p: AProblemRow): string {
  const s = (p.service ?? '').trim();
  if (!s || s === 'all') return '全部服务';
  if (s.startsWith('family:')) return '多服务聚合';
  return s;
}

export function impactTextOf(p: AProblemRow): string {
  const txt = (p.impact ?? '').trim();
  if (txt) return txt;
  try {
    const arr = JSON.parse(p.impacted ?? '[]') as unknown;
    if (Array.isArray(arr) && arr.length > 0) return `${arr.length} 个受影响实体`;
  } catch {
    /* 影响面没落库 */
  }
  return '未评估';
}
