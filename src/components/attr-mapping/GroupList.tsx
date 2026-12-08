// 左侧映射组列表：选中一组在右侧编辑规则；组名就地改，勾选框控制启用，
// 停用的组保留配置但不参与映射（排查"为什么没生效"时比删掉更快能试回来）。
import type { MappingGroup } from './types';

interface Props {
  groups: MappingGroup[];
  selectedId: string;
  maxGroups: number;
  onSelect: (id: string) => void;
  onAdd: () => void;
  onPatch: (id: string, patch: Partial<MappingGroup>) => void;
  onDelete: (id: string) => void;
}

export function GroupList({ groups, selectedId, maxGroups, onSelect, onAdd, onPatch, onDelete }: Props) {
  return (
    <aside data-testid="am-groups" style={{ width: 300, flex: '0 0 300px', display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--t2)' }}>映射组 {groups.length} / {maxGroups}</span>
        <button className="btn" data-testid="am-group-new" onClick={onAdd} disabled={groups.length >= maxGroups}>+ 新建映射组</button>
      </div>

      {groups.length === 0 && (
        <div className="dim" style={{ fontSize: 12, padding: '8px 2px', lineHeight: 1.7 }}>
          还没有映射组。新建一组，把团队自己的属性名（如 llm.model）指向平台的统一字段（如 model）。
        </div>
      )}

      {groups.map((g, i) => {
        const on = g.id === selectedId;
        return (
          <div
            key={g.id}
            data-testid="am-group-item"
            onClick={() => onSelect(g.id)}
            style={{
              display: 'flex', flexDirection: 'column', gap: 6, padding: '6px 8px',
              border: '1px solid ' + (on ? 'var(--primary)' : 'var(--line)'),
              borderLeft: '3px solid ' + (on ? 'var(--primary)' : 'transparent'),
              borderRadius: 'var(--r)',
              background: on ? 'var(--surface-2)' : 'var(--surface)',
              cursor: 'pointer',
            }}>
            <div className="row" style={{ gap: 6 }}>
              <input
                type="checkbox"
                checked={g.enabled}
                aria-label={`启用映射组「${g.name || i + 1}」`}
                onClick={e => e.stopPropagation()}
                onChange={e => onPatch(g.id, { enabled: e.target.checked })}
              />
              <input
                className="input"
                style={{ height: 26, fontSize: 12.5 }}
                value={g.name}
                placeholder="组名，如：团队 A / Phoenix"
                onClick={e => e.stopPropagation()}
                onChange={e => onPatch(g.id, { name: e.target.value })}
              />
            </div>
            <div className="row" style={{ gap: 6 }}>
              <span className="dim" style={{ fontSize: 11.5 }}>
                第 {i + 1} 优先级 · {g.rules.length} 条规则 · {g.enabled ? '启用中' : '已停用'}
              </span>
              <span className="spacer" />
              <button
                className="btn btn-ghost"
                data-testid="am-group-delete"
                style={{ height: 22, padding: '0 6px', fontSize: 11.5 }}
                onClick={e => { e.stopPropagation(); onDelete(g.id); }}>
                删除
              </button>
            </div>
          </div>
        );
      })}
    </aside>
  );
}
