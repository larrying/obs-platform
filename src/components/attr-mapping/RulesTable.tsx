// 右侧规则表：一行一条「来源属性 → 目标字段」。行顺序即优先级，
// 同一组里一个目标字段只能映射一次（重复 target 后端会 400，页面上也不给选）。
import type { MappingGroup, MappingRule } from './types';
import { TRANSFORM_OPTIONS, targetLabel } from './types';

interface Props {
  group: MappingGroup | null;
  targets: string[];
  maxRules: number;
  onPatchRule: (index: number, patch: Partial<MappingRule>) => void;
  onAddRule: () => void;
  onDeleteRule: (index: number) => void;
}

export function RulesTable({ group, targets, maxRules, onPatchRule, onAddRule, onDeleteRule }: Props) {
  if (!group) {
    return (
      <section data-testid="am-rules" style={{ flex: 1, minWidth: 0 }}>
        <div className="empty">
          <div className="e-main">还没有选中的映射组</div>
          <div className="e-why">左上角「新建映射组」建一组，然后在右边逐条填「来源属性 → 目标字段」。</div>
        </div>
      </section>
    );
  }

  // 同一组里已经用掉的 target 不再出现在下拉框里：省一次 400
  const used = new Set(group.rules.map(r => r.target.trim()).filter(Boolean));

  return (
    <section data-testid="am-rules" style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div className="row" style={{ gap: 8 }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>{group.name || '未命名组'}</span>
        <span className="dim" style={{ fontSize: 11.5 }}>
          共 {group.rules.length} / {maxRules} 条 · 组内顺序即优先级，先命中的规则占住目标字段
        </span>
        <span className="spacer" />
        <button className="btn" onClick={onAddRule} disabled={group.rules.length >= maxRules}>+ 添加规则</button>
      </div>

      {group.rules.length === 0 ? (
        <div className="empty">
          <div className="e-main">这一组还没有规则</div>
          <div className="e-why">点「添加规则」，把一条埋点属性指到平台字段上。</div>
        </div>
      ) : (
        <table className="tbl dense">
          <thead>
            <tr>
              <th style={{ width: '32%' }}>来源属性（span 上的键）</th>
              <th style={{ width: '22%' }}>目标字段</th>
              <th style={{ width: '16%' }}>转换</th>
              <th style={{ width: '22%' }}>备用属性（可选）</th>
              <th className="actions-col" />
            </tr>
          </thead>
          <tbody>
            {group.rules.map((rule, index) => (
              <tr key={index} data-testid="am-rule-row">
                <td>
                  <input
                    className="input mono"
                    data-testid="am-rule-source"
                    value={rule.source}
                    placeholder="如 llm.model / gen_ai.request.model"
                    onChange={e => onPatchRule(index, { source: e.target.value })}
                  />
                </td>
                <td>
                  <select
                    className="input"
                    data-testid="am-rule-target"
                    value={rule.target}
                    onChange={e => onPatchRule(index, { target: e.target.value })}>
                    <option value="">— 选择目标字段 —</option>
                    {targets.map(t => (
                      // 已被本组其它规则用掉的字段标出来但不禁用：禁选会让"改完才发现选不到"更费解
                      <option key={t} value={t} disabled={used.has(t) && t !== rule.target.trim()}>
                        {targetLabel(t)} · {t}
                      </option>
                    ))}
                    {rule.target !== '' && !targets.includes(rule.target) && (
                      <option value={rule.target}>{rule.target}（不在白名单）</option>
                    )}
                  </select>
                </td>
                <td>
                  <select
                    className="input"
                    data-testid="am-rule-transform"
                    value={rule.transform ?? ''}
                    onChange={e => onPatchRule(index, { transform: e.target.value })}>
                    {TRANSFORM_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </td>
                <td>
                  <input
                    className="input mono"
                    data-testid="am-rule-fallback"
                    value={rule.fallback ?? ''}
                    placeholder="来源缺失时用它"
                    onChange={e => onPatchRule(index, { fallback: e.target.value })}
                  />
                </td>
                <td className="actions-col">
                  <div className="row-actions">
                    <button onClick={() => onDeleteRule(index)}>删除</button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
