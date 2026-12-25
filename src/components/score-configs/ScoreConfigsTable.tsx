// 维度列表：一行一个维度（名称 / 类型 / 范围或选项 / 描述 / 状态 / 归档 / 操作）。
//
// 这里用原生 <table> 而不是 ui 的 Table：DOM 契约要求每行带 data-testid="sc-row"，
// 归档行要整行变灰（style.opacity），Table 不往行上透传属性。表格类名沿用 .tbl dense，
// 与其它页面的表格同一套几何。
import { Pill } from '../../ui';
import type { ScoreConfig } from './api';
import { kindLabel, summaryOf } from './model';

export function ScoreConfigsTable({ configs, onEdit, onToggleArchived }: {
  configs: ScoreConfig[];
  onEdit: (index: number) => void;
  onToggleArchived: (index: number, archived: boolean) => void;
}) {
  return (
    <div className="tbl-wrap" data-testid="sc-list">
      <table className="tbl dense">
        <thead>
          <tr>
            <th>名称</th>
            <th>类型</th>
            <th>范围 / 选项</th>
            <th>描述</th>
            <th>状态</th>
            <th title="归档后行变灰；历史评分不受影响">归档</th>
            <th className="actions-col" />
          </tr>
        </thead>
        <tbody>
          {configs.map((c, i) => {
            const summary = summaryOf(c);
            return (
              <tr key={c.name} data-testid="sc-row" style={c.archived ? { opacity: 0.55 } : undefined}>
                <td className="mono">{c.name}</td>
                <td>{kindLabel(c.kind)}</td>
                <td className="dim" title={summary}>{summary}</td>
                <td className="dim" title={c.description ?? ''}>{c.description || '—'}</td>
                <td>{c.archived ? <Pill state="plain">归档</Pill> : <Pill state="ok">启用</Pill>}</td>
                <td>
                  <label className="check-hit" title={c.archived ? `取消归档 ${c.name}` : `归档 ${c.name}`}>
                    <input type="checkbox" data-testid="sc-archive" aria-label={`归档 ${c.name}`}
                      checked={c.archived ?? false}
                      onChange={e => onToggleArchived(i, e.target.checked)} />
                  </label>
                </td>
                <td className="actions-col">
                  <span className="row-actions">
                    <button data-testid="sc-edit" onClick={() => onEdit(i)}>编辑</button>
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
