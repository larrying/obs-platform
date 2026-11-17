// 日志管道：Datadog Log Pipelines/Processors 的最小等价（只做 UI）
import { useState } from 'react';
import { Card, Kpi, PageWrap, Pill, Table, TitleRow, toast } from '../ui';

interface Step { order: number; name: string; type: string; detail: string; enabled: boolean; hit: string }

const PIPELINE: Step[] = [
  { order: 1, name: '解析 JSON', type: 'parser', detail: 'json: message → attributes', enabled: true, hit: '92%' },
  { order: 2, name: '补服务标签', type: 'attribute', detail: 'service ← resource.service.name', enabled: true, hit: '100%' },
  { order: 3, name: '脱敏手机号', type: 'redact', detail: 'regex 1[3-9]\\d{9} → ***', enabled: true, hit: '0.4%' },
  { order: 4, name: '丢弃 debug', type: 'filter', detail: 'level:debug AND service:cs-agent', enabled: true, hit: '7%' },
  { order: 5, name: '采样（1:10）', type: 'sampler', detail: '仅 info 级别', enabled: false, hit: '—' },
];

export default function LogPipelines() {
  const [tab, setTab] = useState<'pipeline' | 'indexes'>('pipeline');
  return (
    <PageWrap>
      <TitleRow title={<span className="row" style={{ gap: 8 }}>日志管道<Pill state="plain">示例数据</Pill></span>}
        actions={<button className="btn" onClick={() => toast('示例：新建处理器')}>+ 新建处理器</button>} />
      <div className="queryrow">
        <div className="seg">
          <button className={tab === 'pipeline' ? 'on' : ''} onClick={() => setTab('pipeline')}>管道</button>
          <button className={tab === 'indexes' ? 'on' : ''} onClick={() => setTab('indexes')}>索引与保留</button>
        </div>
        <span className="spacer" /><span className="dim" style={{ fontSize: 11.5 }}>Doris 侧执行，这里只配置与预览</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="处理器" value={String(PIPELINE.length)} foot={`${PIPELINE.filter(p => p.enabled).length} 启用`} actions={false} />
          <Kpi label="解析成功率" value="99.2%" actions={false} />
          <Kpi label="脱敏命中" value="0.4%" foot="手机号" actions={false} />
          <Kpi label="丢弃" value="7%" foot="debug 级别" actions={false} />
        </div>

        {tab === 'pipeline' ? (
          <Card title="处理器顺序" sub="自上而下执行，命中即停的用 filter 表达">
            <Table<Step> dense
              cols={[
                { key: 'order', label: '#', right: true, render: r => String(r.order) },
                { key: 'name', label: '名称' },
                { key: 'type', label: '类型', render: r => <Pill state="plain">{r.type}</Pill> },
                { key: 'detail', label: '配置', render: r => <span className="mono dim">{r.detail}</span> },
                { key: 'hit', label: '命中率', right: true },
                { key: 'enabled', label: '状态', render: r => <Pill state={r.enabled ? 'ok' : 'plain'}>{r.enabled ? '启用' : '停用'}</Pill> },
              ]}
              rows={PIPELINE} />
          </Card>
        ) : (
          <Card title="索引与保留" sub="按索引决定保留与采样">
            <Table<{ name: string; filter: string; days: number; volume: string }> dense
              cols={[
                { key: 'name', label: '索引' },
                { key: 'filter', label: '过滤', render: r => <span className="mono dim">{r.filter}</span> },
                { key: 'days', label: '保留', right: true, render: r => `${r.days} 天` },
                { key: 'volume', label: '日量', right: true },
              ]}
              rows={[
                { name: 'logs-app', filter: 'service:*', days: 7, volume: '86 GB' },
                { name: 'logs-error', filter: 'status:error', days: 30, volume: '4 GB' },
                { name: 'logs-access', filter: 'source:nginx', days: 3, volume: '120 GB' },
              ]} />
          </Card>
        )}
      </div>
    </PageWrap>
  );
}
