// Prompt label 是「环境指针」：同一个 prompt 下，一个 label 只指向一个版本（唯一性由后端维护），
// SDK 通过 GET /prompts?name=x&label=production 取到那个版本。页面只负责展示、筛选和移动指针。
// 这里的纯函数与渲染分开，因为版本排序/筛选口径要能手算验证（selftest.ts）。

export type LabelFilter = 'all' | 'production' | 'latest';
export type LabelTone = 'ok' | 'plain' | 'muted';

/** 顶部筛选的取值与文案：URL 里的 ?label= 直接存 'production' / 'latest' */
export const LABEL_FILTERS: [LabelFilter, string][] = [
  ['all', '全部'],
  ['production', '只看 production'],
  ['latest', '只看 latest'],
];

/**
 * production 是线上在跑的版本 → ok 风格；latest 是最近保存 → plain；
 * 其它自定义 label（staging / canary…）不改变语义，用 muted 以免看起来像生产。
 */
export function labelTone(label: string): LabelTone {
  if (label === 'production') return 'ok';
  if (label === 'latest') return 'plain';
  return 'muted';
}

export function hasLabel(labels: string[] | undefined, label: string): boolean {
  return (labels ?? []).includes(label);
}

export function matchLabelFilter(labels: string[] | undefined, filter: LabelFilter): boolean {
  return filter === 'all' || hasLabel(labels, filter);
}

/** "3" / "v2" / "v2.1" 里取数字部分：取不到返回 NaN（非数字版本号） */
function versionNumber(version: string): number {
  const m = /^[vV]?(\d+(?:\.\d+)?)/.exec(version.trim());
  return m ? Number(m[1]) : NaN;
}

/** 版本降序：数字版本按数值比（v10 在 v9 前面），非数字版本退回字符串降序并排在最后 */
export function compareVersionDesc(a: string, b: string): number {
  const na = versionNumber(a), nb = versionNumber(b);
  const fa = Number.isFinite(na), fb = Number.isFinite(nb);
  if (fa && fb) return na === nb ? 0 : nb - na;
  if (fa !== fb) return fa ? -1 : 1;
  return b.localeCompare(a, 'zh-CN');
}

/** 版本列表默认顺序：version 降序；同号时按名称升序，保证同一个 prompt 的版本挨在一起 */
export function sortVersionsDesc<T extends { name: string; version: string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => compareVersionDesc(a.version, b.version) || a.name.localeCompare(b.name, 'zh-CN'));
}

export function countByLabel<T extends { labels?: string[] }>(rows: T[]): Record<LabelFilter, number> {
  return {
    all: rows.length,
    production: rows.filter(r => hasLabel(r.labels, 'production')).length,
    latest: rows.filter(r => hasLabel(r.labels, 'latest')).length,
  };
}
