// 规则列表：只渲染，不取数。
// 触发次数与最后触发来自同一次加载的告警事件（/alerts 里按 rule_id 归并），
// 规则本体只有 last_fired_ms、没有次数，所以这两列只用当前时间窗内的事件，
// 列头也写明是本窗口的口径，不假装是全量历史。
import type { AAlertRule, AChannel } from '../../data/agentApi';
import { nf, Pill, SeverityPill, ts } from '../../ui';

export interface RuleStat { fired: number; lastMs: number }

const METRIC_LABEL: Record<string, string> = {
  error_rate: '错误率 %',
  p95_latency: 'P95 延迟 ms',
  cost: '成本 USD',
  requests: '请求数',
  tool_error_rate: '工具失败率 %',
  low_score_rate: '评分通过率 %',
  pii_leak_rate: '敏感信息率 %',
  truncation_rate: '输出截断率 %',
};

const DIM_LABEL: Record<string, string> = {
  service: '服务',
  model: '模型',
  tool: '工具',
  agent: '智能体',
  team: '团队',
};

export function ruleStats(alerts: { rule_id?: string; rule_name?: string; started_ms?: number }[]) {
  const m = new Map<string, RuleStat>();
  for (const a of alerts) {
    const key = a.rule_id || a.rule_name || '';
    const cur = m.get(key) ?? { fired: 0, lastMs: 0 };
    m.set(key, { fired: cur.fired + 1, lastMs: Math.max(cur.lastMs, a.started_ms ?? 0) });
  }
  return m;
}

export function RuleTable({ rules, stats, channels, winText, onEdit, onDelete }: {
  rules: AAlertRule[];
  stats: Map<string, RuleStat>;
  channels: AChannel[];
  winText: string;
  onEdit: (r: AAlertRule) => void;
  onDelete: (r: AAlertRule) => void;
}) {
  return (
    <div className="tbl-wrap">
      <table className="tbl dense">
        <thead>
          <tr>
            <th>规则</th>
            <th>条件</th>
            <th>持续</th>
            <th>范围</th>
            <th>级别</th>
            <th>状态</th>
            <th className="num">触发次数</th>
            <th>最后触发</th>
            <th>目标通道</th>
            <th className="actions-col" />
          </tr>
        </thead>
        <tbody>
          {rules.map(r => {
            const st = stats.get(r.id) ?? { fired: 0, lastMs: 0 };
            const scope = Object.entries(r.scope ?? {});
            const chIds = r.channels ?? [];
            return (
              <tr key={r.id} data-testid={'alerts-rule-row-' + r.name}>
                <td>{r.name}</td>
                <td>
                  <span className="mono">{METRIC_LABEL[r.metric] ?? r.metric} {r.comparator} {nf(r.threshold)}</span>
                  <span className="dim"> · {Math.round((r.window_s ?? 0) / 60)} 分钟窗口</span>
                </td>
                <td>{r.for_s ? `${r.for_s}s` : '立即'}</td>
                <td>
                  {scope.length > 0
                    ? <span className="mono">{scope.map(([k, v]) => `${DIM_LABEL[k] ?? k}=${v}`).join('，')}</span>
                    : <span className="dim">全部</span>}
                  {r.group_by && <span className="dim"> · 按 {DIM_LABEL[r.group_by] ?? r.group_by} 分组</span>}
                </td>
                <td><SeverityPill severity={r.severity} /></td>
                <td><Pill state={r.enabled ? 'ok' : 'nodata'}>{r.enabled ? '启用' : '停用'}</Pill></td>
                <td className="num" title={`${winText}内产生的告警事件数`}>
                  {st.fired > 0 ? st.fired : <span className="dim">0</span>}
                </td>
                <td className="mono">{st.lastMs > 0 ? ts(st.lastMs) : <span className="dim">从未</span>}</td>
                <td>
                  {chIds.length === 0
                    ? <span className="dim" title="没绑定通知通道：事件仍会推到 webhook 出口，只是不再额外发通道">只走 webhook</span>
                    : <span className="row" style={{ gap: 4 }}>
                      {chIds.map(id => <Pill key={id} state="plain">{channels.find(c => c.id === id)?.name ?? id}</Pill>)}
                    </span>}
                </td>
                <td className="actions-col">
                  <span className="row-actions">
                    <button data-testid="alerts-rule-edit" onClick={() => onEdit(r)}>编辑</button>
                    <button onClick={() => onDelete(r)}>删除</button>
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
