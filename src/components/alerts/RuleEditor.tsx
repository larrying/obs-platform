// 规则新建 / 编辑（同一个表单）：阈值、比较符、窗口、持续时长、严重度、范围、分组、无数据策略、通知渠道。
//
// 三个口径问题在这里修掉：
// 1) 指标选项必须等于后端 engine.measure 真正支持的指标（error_rate/p95_latency/cost/requests/
//    tool_error_rate/low_score_rate/pii_leak_rate/truncation_rate）；编辑一条取值不在列表里的
//    老规则时把原值作为一项保留，否则下拉框会显示成别的指标（撞谎）。
// 2) 阈值允许 0（“只要出现就告警”，现有 rule_pii_leak_rate 就是 0），只拒绝负数与非数字。
// 3) 历史回放预览不再本地做（那是内部告警平台的能力），替换成一行只读说明。
import { useState } from 'react';
import { type AAlertRule, type AChannel } from '../../data/agentApi';
import { Field, Input, Modal, Select, toast } from '../../ui';

const METRIC_OPTS: [string, string][] = [
  ['error_rate', '错误率 %'],
  ['p95_latency', 'P95 延迟 ms'],
  ['cost', '成本 USD'],
  ['requests', '请求数'],
  ['tool_error_rate', '工具失败率 %'],
  ['low_score_rate', '评分通过率 %'],
  ['pii_leak_rate', '敏感信息率 %'],
  ['truncation_rate', '输出截断率 %'],
];
const SCOPE_OPTS: [string, string][] = [['', '全部范围'], ['service', '服务'], ['model', '模型'], ['tool', '工具'], ['agent', '智能体'], ['team', '团队']];
const GROUP_OPTS: [string, string][] = [['', '不分组'], ['service', '服务'], ['model', '模型'], ['tool', '工具'], ['agent', '智能体']];
const NODATA_OPTS: [string, string][] = [['nodata', '显示无数据'], ['nodata_notify', '显示无数据并通知'], ['ok', '视为正常'], ['zero', '按 0 计算']];
const SEVERITY_OPTS: [string, string][] = [['warning', '警告'], ['critical', '严重'], ['info', '提示']];

interface Draft {
  name: string; metric: string; comparator: string; threshold: string; windowMin: string; forS: string;
  severity: string; scopeKey: string; scopeValue: string; groupBy: string; noData: string;
  channels: string[]; enabled: boolean;
}

function draftOf(rule: AAlertRule | null): Draft {
  const scope = Object.entries(rule?.scope ?? {})[0];
  return {
    name: rule?.name ?? '',
    metric: rule?.metric ?? 'error_rate',
    comparator: rule?.comparator ?? '>',
    threshold: rule ? String(rule.threshold) : '10',
    windowMin: String(Math.round((rule?.window_s ?? 300) / 60)),
    forS: String(rule?.for_s ?? 0),
    severity: rule?.severity ?? 'warning',
    scopeKey: scope?.[0] ?? '',
    scopeValue: scope?.[1] ?? '',
    groupBy: rule?.group_by ?? '',
    noData: rule?.no_data || 'nodata',
    channels: rule?.channels ?? [],
    enabled: rule?.enabled ?? true,
  };
}

export function RuleEditor({ rule, channels, onClose, onSaved }: {
  rule: AAlertRule | null;
  channels: AChannel[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [d, setD] = useState<Draft>(() => draftOf(rule));
  const [formErr, setFormErr] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (patch: Partial<Draft>) => setD(x => ({ ...x, ...patch }));

  // 老规则的指标/范围维度可能不在白名单里：保留原值，别让下拉框替它“变身”
  const metricOpts = METRIC_OPTS.some(([k]) => k === d.metric) ? METRIC_OPTS : [[d.metric, `${d.metric}（未知指标，原样保留）`] as [string, string], ...METRIC_OPTS];
  const scopeOpts = SCOPE_OPTS.some(([k]) => k === d.scopeKey) ? SCOPE_OPTS : [[d.scopeKey, d.scopeKey] as [string, string], ...SCOPE_OPTS];
  const metricLabel = METRIC_OPTS.find(([k]) => k === d.metric)?.[1] ?? d.metric;
  const scopeLabel = SCOPE_OPTS.find(([k]) => k === d.scopeKey)?.[1] ?? d.scopeKey;

  const save = async () => {
    setFormErr('');
    const name = d.name.trim();
    if (!name) { setFormErr('请填写规则名称'); return; }
    const threshold = Number(d.threshold);
    if (!isFinite(threshold) || threshold < 0) { setFormErr('阈值必须是非负数（0 表示只要出现就告警）'); return; }
    const minutes = Number(d.windowMin);
    if (!isFinite(minutes) || minutes <= 0) { setFormErr('窗口必须是大于 0 的分钟数'); return; }
    const forS = Number(d.forS);
    if (!isFinite(forS) || forS < 0) { setFormErr('持续时长必须是非负秒数（0 = 立即触发）'); return; }
    setSaving(true);
    try {
      const res = await fetch('/api/v1/alert-rules', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(rule ? { id: rule.id } : {}),
          name, metric: d.metric, comparator: d.comparator, threshold,
          window_s: Math.round(minutes * 60), for_s: Math.round(forS),
          severity: d.severity, enabled: rule ? d.enabled : true,
          // 编辑时合并原有 scope：表单只暴露一个键，其余键不能丢
          scope: {
            ...(rule?.scope ?? {}),
            ...(d.scopeKey ? (d.scopeValue.trim() ? { [d.scopeKey]: d.scopeValue.trim() } : {}) : {}),
          },
          channels: d.channels,
          group_by: d.groupBy,
          no_data: d.noData,
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      toast(rule ? '规则已更新' : '规则已创建');
      onSaved();
    } catch (e) {
      setFormErr('保存失败：' + String((e as Error).message));
    } finally {
      setSaving(false);
    }
  };

  const scopeCount = Object.keys(rule?.scope ?? {}).length;

  return (
    <Modal title={rule ? '编辑告警规则' : '新建告警规则'} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>取消</button>
      <button className="btn btn-primary" disabled={saving} title={saving ? '正在保存…' : (rule ? '保存这条规则' : '创建规则')} onClick={save}>{rule ? '保存' : '创建'}</button>
    </>}>
      <Field label="规则名称"><Input value={d.name} onChange={v => set({ name: v })} placeholder="如：错误率过高" /></Field>
      <div className="grid2">
        <Field label="指标"><Select value={d.metric} onChange={v => set({ metric: v })} options={metricOpts} /></Field>
        <Field label="条件"><Select value={d.comparator} onChange={v => set({ comparator: v })} options={[['>', '大于'], ['<', '小于']]} /></Field>
      </div>
      <div className="grid2">
        <Field label="阈值" hint="0 = 只要出现就告警"><Input value={d.threshold} onChange={v => set({ threshold: v })} placeholder="10" /></Field>
        <Field label="窗口" hint="分钟"><Input value={d.windowMin} onChange={v => set({ windowMin: v })} placeholder="5" /></Field>
      </div>
      <div className="grid2">
        <Field label="级别"><Select value={d.severity} onChange={v => set({ severity: v })} options={SEVERITY_OPTS} /></Field>
        <Field label="持续时长" hint="秒，0 = 立即触发"><Input value={d.forS} onChange={v => set({ forS: v })} placeholder="60" /></Field>
      </div>
      <div className="grid2">
        <Field label="范围维度" hint="留空 = 全部">
          <Select value={d.scopeKey} onChange={v => set({ scopeKey: v })} options={scopeOpts} />
        </Field>
        <Field label="范围取值"><Input value={d.scopeValue} onChange={v => set({ scopeValue: v })}
          placeholder={d.scopeKey ? `如：${d.scopeKey === 'service' ? 'cs-agent' : d.scopeKey === 'model' ? 'gpt-4o' : 'create_invoice'}` : '先选维度'} /></Field>
      </div>
      <div className="grid2">
        <Field label="多告警分组" hint="按该维度每个取值单独告警">
          <Select value={d.groupBy} onChange={v => set({ groupBy: v })} options={GROUP_OPTS} />
        </Field>
        <Field label="无数据时" hint="窗口内没有数据怎么处理">
          <Select value={d.noData} onChange={v => set({ noData: v })} options={NODATA_OPTS} />
        </Field>
      </div>
      {rule && (
        <Field label="状态" hint="停用后规则不再评估、不产出事件">
          <Select value={d.enabled ? '1' : '0'} onChange={v => set({ enabled: v === '1' })} options={[['1', '启用'], ['0', '停用']]} />
        </Field>
      )}
      <Field label="通知渠道" hint={channels.length ? '不选则只走 webhook 出口，不再额外发通道' : '本平台还没有通知通道，规则命中后仍会走 webhook 出口'}>
        <div className="chk-list">
          {channels.length === 0 && <span className="dim" style={{ fontSize: 12 }}>暂无通知通道</span>}
          {channels.map(ch => (
            <label key={ch.id} className="chk">
              <input type="checkbox" checked={d.channels.includes(ch.id)}
                onChange={e => set({ channels: e.target.checked ? [...d.channels, ch.id] : d.channels.filter(x => x !== ch.id) })} />
              {ch.name} <span className="dim">({ch.type})</span>
            </label>
          ))}
        </div>
      </Field>
      <div className="rule-preview">
        <div className="rule-preview-label">触发文案预览</div>
        <div className="rule-preview-body">
          <b>{d.name || '规则名'}</b> · {`${d.scopeKey && d.scopeValue ? `${scopeLabel}=${d.scopeValue} ` : ''}${metricLabel} ${d.comparator}${d.threshold || '—'}（${d.windowMin || '5'} 分钟窗口${Number(d.forS) > 0 ? `，持续 ${d.forS}s` : ''}）`}
          <span className="dim"> → 通知 {d.channels.length ? d.channels.map(id => channels.find(c => c.id === id)?.name ?? id).join('、') : '（未绑定，只走 webhook 出口）'}</span>
        </div>
      </div>
      {rule && scopeCount > 1 && (
        <div className="dim" style={{ fontSize: 11.5, marginTop: 4 }}>
          该规则原有 {scopeCount} 个范围条件（{Object.entries(rule.scope ?? {}).map(([k, v]) => `${k}=${v}`).join('、')}），保存时会保留未改动的键。
        </div>
      )}
      <div className="dim" style={{ fontSize: 11.5, marginTop: 6 }}>
        历史回放与静默由内部告警平台管理，本平台只保存规则并按 webhook 推送事件。
      </div>
      {formErr && <div className="field-error">{formErr}</div>}
    </Modal>
  );
}
