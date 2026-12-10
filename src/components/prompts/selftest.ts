// 手算断言：版本排序、label 筛选、徽标色调。期望值都是常数（与时钟/时区无关），
// 形式照 score-analytics/selftest.ts：check(name, expected, actual) 三元组，任一不符即 ok=false。
import { compareVersionDesc, countByLabel, hasLabel, labelTone, matchLabelFilter, sortVersionsDesc } from './labels';

export interface PromptLabelSelftestCase {
  name: string;
  expected: string;
  actual: string;
  ok: boolean;
}

function check(name: string, expected: string, run: () => string): PromptLabelSelftestCase {
  const actual = run();
  return { name, expected, actual, ok: actual === expected };
}

export function runPromptLabelSelftest(): PromptLabelSelftestCase[] {
  const rows = [
    { name: 'billing', version: 'v9' },
    { name: 'billing', version: 'v10' },
    { name: 'support', version: 'v2' },
    { name: 'legacy', version: 'beta' },
  ];
  const sorted = sortVersionsDesc(rows);
  const labeled: { labels?: string[] }[] = [
    { labels: ['production'] },
    { labels: ['latest', 'production'] },
    { labels: undefined },
    { labels: ['staging'] },
  ];

  return [
    // "v10" < "v9" 是字符串比大小会踩的坑：必须按数值降序
    check('版本降序（数字按数值）', 'v10,v9,v2,beta', () => sorted.map(r => r.version).join(',')),
    check('排序不改原数组', 'v9,v10,v2,beta', () => rows.map(r => r.version).join(',')),
    check('同号版本按名称升序', 'a,b', () => sortVersionsDesc([{ name: 'b', version: '3' }, { name: 'a', version: '3' }]).map(r => r.name).join(',')),
    check('数字版本排在非数字之前', '-1', () => String(Math.sign(compareVersionDesc('v1', 'beta')))),
    check('production / latest / 自定义 的色调', 'ok,plain,muted', () => [labelTone('production'), labelTone('latest'), labelTone('staging')].join(',')),
    check('只看 production', '2', () => String(labeled.filter(r => matchLabelFilter(r.labels, 'production')).length)),
    check('只看 latest', '1', () => String(labeled.filter(r => matchLabelFilter(r.labels, 'latest')).length)),
    check('全部不过滤', '4', () => String(labeled.filter(r => matchLabelFilter(r.labels, 'all')).length)),
    check('没有 labels 的版本不算命中', 'false', () => String(hasLabel(undefined, 'production'))),
    check('筛选计数', 'all=4,production=2,latest=1', () => {
      const c = countByLabel(labeled);
      return `all=${c.all},production=${c.production},latest=${c.latest}`;
    }),
  ];
}
