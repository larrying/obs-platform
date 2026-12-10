import { LABEL_FILTERS, type LabelFilter } from './labels';

/**
 * 版本列表的 label 筛选。取值写进 URL（?label=production），所以刷新和复制链接都能还原；
 * 计数来自当前列表，切筛选后不会出现「筛完一条都没有还以为没数据」。
 */
export function LabelFilterBar({ value, counts, onChange }: {
  value: LabelFilter;
  counts: Record<LabelFilter, number>;
  onChange: (v: LabelFilter) => void;
}) {
  return (
    <select className="btn" data-testid="pl-label-filter" value={value} title="按 label 筛选版本（写进 URL 的 ?label=）"
      onChange={e => onChange(e.target.value as LabelFilter)}>
      {LABEL_FILTERS.map(([k, label]) => <option key={k} value={k}>{`${label}（${counts[k]}）`}</option>)}
    </select>
  );
}
