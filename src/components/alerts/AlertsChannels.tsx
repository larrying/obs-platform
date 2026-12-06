// 告警投递 tab：本页唯一的出口面板 —— 一条 HMAC webhook 推到公司内部告警平台。
//   ① 出口配置（地址 / 签名 / 启停 / 发送测试）
//   ② 通知通道列表与逐条测试（规则用 channels[] 引用它们）
//   ③ 投递记录（失败原因可重发）
// 这里是“看得见的出口”，所以每个区块的空态都给可执行动作，不留死胡同。
import { useState } from 'react';
import { agentApi, type AChannel, type ADelivery } from '../../data/agentApi';
import { Card, Empty, Field, Input, Modal, Pill, Select, Table, toast, ts } from '../../ui';

export type WebhookInfo = Awaited<ReturnType<typeof agentApi.webhook>>['webhook'];

export function AlertsChannels({ wh, channels, deliveries, onReload }: {
  wh: WebhookInfo | null;
  channels: AChannel[];
  deliveries: ADelivery[];
  onReload: () => void;
}) {
  const [whEdit, setWhEdit] = useState(false);
  const [whForm, setWhForm] = useState({ enabled: true, url: '', secret: '' });

  return (
    <div data-testid="alerts-channels">
      <Card title="告警出口（内部告警平台）" sub="Obs 只产出事件；分组、升级、值班、通知由公司告警平台负责"
        right={<div className="row" style={{ gap: 6 }}>
          <button className="btn btn-ghost" disabled={!wh?.enabled}
            title={wh?.enabled ? '向已配置的地址发一条测试事件' : '先在「编辑」里配置 Webhook 地址并启用'}
            onClick={async () => {
              try { await agentApi.testWebhook(); toast('已发送测试事件'); onReload(); }
              catch (e) { toast('测试失败：' + String((e as Error).message)); }
            }}>发送测试</button>
          <button className="btn" onClick={() => {
            setWhForm({ enabled: wh?.enabled ?? true, url: wh?.url ?? '', secret: '' });
            setWhEdit(true);
          }}>编辑</button>
        </div>}>
        <div className="row" style={{ gap: 18, fontSize: 12.5, flexWrap: 'wrap' }}>
          <span>状态 <Pill state={wh?.enabled ? 'ok' : 'plain'}>{wh?.enabled ? '已启用' : '未配置'}</Pill></span>
          <span>端点 <span className="mono">{wh?.url || '—'}</span></span>
          <span>签名 <Pill state={wh?.secret_set ? 'ok' : 'plain'}>{wh?.secret_set ? 'HMAC-SHA256' : '无'}</Pill></span>
        </div>
        <div className="dim" style={{ fontSize: 11.5, marginTop: 6, lineHeight: 1.7 }}>
          事件类型：firing / updated / resolved / nodata / test；每条带 <span className="mono">fingerprint</span>（规则+分组）与
          <span className="mono"> event_id</span> 幂等键，请求头 <span className="mono">X-Obs-Signature</span> 用 HMAC-SHA256 签名；
          失败按 1s→4s→16s 重试，全部失败会记在下方投递记录里，可手工重发。
        </div>
      </Card>

      <div style={{ height: 10 }} />
      <Card title="通知通道" sub="规则命中的事件按通道再发一份；通道本身的升级策略在内部平台配置"
        right={<button className="lnk" onClick={onReload}>刷新</button>}>
        {channels.length === 0 ? (
          <Empty main="还没有通知通道"
            why="通道只在规则里被引用（channels[]）；不配通道时规则仍会走上面的 webhook 出口，事件不会丢"
            action={<button className="btn" onClick={() => { setWhForm({ enabled: wh?.enabled ?? true, url: wh?.url ?? '', secret: '' }); setWhEdit(true); }}>配置 Webhook 出口</button>} />
        ) : (
          <Table<AChannel> dense cols={[
            { key: 'name', label: '通道' },
            { key: 'type', label: '类型', render: c => <span className="mono">{c.type}</span> },
            { key: 'enabled', label: '状态', render: c => <Pill state={c.enabled ? 'ok' : 'nodata'}>{c.enabled ? '启用' : '停用'}</Pill> },
            { key: 'last_sent_ms', label: '最近发送', render: c => (c.last_sent_ms ? <span className="mono">{ts(c.last_sent_ms)}</span> : <span className="dim">从未</span>) },
            { key: 'last_error', label: '最近错误', render: c => (c.last_error ? <span style={{ color: 'var(--bad)' }}>{c.last_error}</span> : <span className="dim">—</span>) },
          ]} rows={channels}
            rowActions={c => <button onClick={async () => {
              try { await agentApi.testChannel(c.id); toast('测试已发送'); onReload(); }
              catch (e) { toast('测试失败：' + String((e as Error).message)); onReload(); }
            }}>测试</button>} />
        )}
      </Card>

      <div style={{ height: 10 }} />
      <Card title="投递记录" sub="最近 100 次投递（含重试与失败原因）"
        right={<button className="lnk" onClick={onReload}>刷新</button>}>
        {deliveries.length === 0 ? (
          <Empty main="还没有投递记录"
            why="触发一次规则，或点上面「发送测试」往内部告警平台发一条事件后，这里会出现投递结果"
            action={<button className="btn" onClick={async () => {
              try { await agentApi.testWebhook(); toast('已发送测试事件'); onReload(); }
              catch (e) { toast('测试失败：' + String((e as Error).message)); }
            }}>发送一条测试事件</button>} />
        ) : (
          <Table<ADelivery> dense
            rowTone={r => (r.code >= 200 && r.code < 300 ? 'ok' : 'bad')}
            cols={[
              { key: 'ts_ms', label: '时间', render: r => <span className="mono">{ts(r.ts_ms)}</span> },
              { key: 'event', label: '事件', render: r => <Pill state="plain">{r.event}</Pill> },
              { key: 'fingerprint', label: 'fingerprint', render: r => <span className="mono clamp1" style={{ maxWidth: 260 }}>{r.fingerprint || '—'}</span> },
              { key: 'attempt', label: '次数', right: true },
              { key: 'code', label: 'HTTP', right: true, render: r => (r.code ? String(r.code) : '—') },
              { key: 'error', label: '错误', render: r => (r.error ? <span style={{ color: 'var(--bad)' }}>{r.error}</span> : '—') },
            ]}
            rows={deliveries}
            rowActions={r => <button onClick={async () => {
              try { await agentApi.resendDelivery(r.id); toast('已重发'); onReload(); }
              catch (e) { toast('重发失败：' + String((e as Error).message)); }
            }}>重发</button>} />
        )}
      </Card>

      {whEdit && (
        <Modal title="内部告警平台 webhook" onClose={() => setWhEdit(false)} footer={<>
          <button className="btn" onClick={() => setWhEdit(false)}>取消</button>
          <button className="btn btn-primary" onClick={async () => {
            try {
              await agentApi.setWebhook({ enabled: whForm.enabled, url: whForm.url, secret: whForm.secret });
              setWhEdit(false); toast('已保存'); onReload();
            } catch (e) { toast('保存失败：' + String((e as Error).message)); }
          }}>保存</button>
        </>}>
          <Field label="启用" hint="停用后规则命中只记事件，不推送">
            <Select value={whForm.enabled ? '1' : '0'} onChange={v => setWhForm(f => ({ ...f, enabled: v === '1' }))} options={[['1', '启用'], ['0', '停用']]} />
          </Field>
          <Field label="Endpoint" hint="内部平台的告警接收地址"><Input value={whForm.url} onChange={v => setWhForm(f => ({ ...f, url: v }))} placeholder="https://alert.internal/api/obs/events" /></Field>
          <Field label="HMAC 密钥" hint={wh?.secret_set ? '已配置；留空 = 清空密钥（不再签名）' : '留空表示不签名；接收方用 X-Obs-Signature 校验'}>
            <Input value={whForm.secret} onChange={v => setWhForm(f => ({ ...f, secret: v }))} placeholder="shared-secret" />
          </Field>
        </Modal>
      )}
    </div>
  );
}
