// 属性映射的共享类型：与后端 server/internal/attrmap 的 JSON 文档一一对应。
// transform 用 string 而不是联合类型：老文档里可能有本页还不认识的值，
// 读进来照样能显示，保存时由后端给出「不支持」的中文原因。
export interface MappingRule {
  source: string;
  target: string;
  transform?: string;
  fallback?: string;
}

export interface MappingGroup {
  id: string;
  name: string;
  enabled: boolean;
  rules: MappingRule[];
}

/** GET / POST /api/v1/attr-mapping 的响应：整份文档 + target 白名单（下拉框的数据源）。 */
export interface MappingDoc {
  groups: MappingGroup[];
  targets: string[];
}

/** 一条规则的命中记录：source 是真正取到值的属性名（可能是备用属性）。 */
export interface MappingHit {
  source: string;
  target: string;
  value: string;
  rule_group: string;
}

export interface MappingTestResult {
  mapped: Record<string, string>;
  hits: MappingHit[];
}

/** 后端数量上限（attrmap.MaxGroups / MaxRulesPerGroup）：页面据此禁用「新建 / 添加」。 */
export const MAX_GROUPS = 8;
export const MAX_RULES_PER_GROUP = 32;

/** target 的中文说明：下拉框与结果表都显示「中文名 + 字段名」，只给字段名不好选。 */
export const TARGET_LABELS: Record<string, string> = {
  model: '模型',
  provider: '供应商',
  prompt_tokens: '输入 token',
  completion_tokens: '输出 token',
  cost_usd: '成本（USD）',
  session_id: '会话 ID',
  user_id: '用户 ID',
  tool_name: '工具名',
  kind: 'span 类型',
  app: '应用',
  prompt_version: 'Prompt 版本',
};

/** transform 的选项：一条规则只做一个动作，lower 不顺带去空白、trim 不转大小写。 */
export const TRANSFORM_OPTIONS: [string, string][] = [
  ['', '不转换'],
  ['lower', 'lower · 转小写'],
  ['trim', 'trim · 去首尾空白'],
];

export const targetLabel = (target: string) => TARGET_LABELS[target] ?? target;
