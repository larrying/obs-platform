// 告警历史 tab（E4）：只读回看。时间范围复用全局 win（与其它页面同一套口径），
// severity/status 服务端筛选，点行开抽屉看时间线。
//
// 数据来自 /api/v1/alert-history（alerts 表按 started_ms 倒序）。库里没有独立的事件表，
// 所以抽屉里只画有据可查的节点：created（started_ms）与 resolved（ended_ms>0 才有）——
// 恢复时间不能按“现在”推算出来，那是编造。
import { useEffect, useMemo, useState } from 'react';
import { agentApi } from '../../data/agentApi';
import { errText } from '../../hooks';
import {
  Card, Drawer, Empty, ErrorState, Select, SeverityPill, SkeletonRows, StatusPill, Table, tsFull, winLabel, winToRange,
} from '../../ui';

export interface AAlertHistory {
  id: string; rule_id: string; rule_name: string; severity: string; status: string;
  service: string; namespace: string; env: string;
  started_ms: number; resolved_ms: number; message: string;
}

export interface AAlertHistoryEvent { ts_ms: number; type: string; text: string }

interface HistoryDoc { items: AAlertHistory[]; total: number }
interface HistoryDetail { alert: AAlertHistory; events: AAlertHistoryEvent[] }

const SEVERITY_OPTS: [string, string][] = [
  ['', '全部级别'], ['critical', '严重'], ['warning', '警告'], ['info', '提示'],
];
const STATUS_OPTS: [string, string][] = [
  ['all', '全部状态'], ['open', '活跃'], ['ack', '已确认'], ['closed', '已关闭'], ['nodata', '无数据'],
];

/** 持续时长：两个时间点之间，不猜。 */
function durText(spanMs: number): string {
  if (!Number.isFinite(spanMs) || spanMs < 0) return '—';
  if (spanMs < 60_000) return Math.max(1, Math.round(spanMs / 1000)) + 's';
  if (spanMs < 3600_000) return Math.round(spanMs / 60_000) + 'm';
  return (spanMs / 3600_000).toFixed(1) + 'h';
}

export function AlertHistory({ win }: { win: string }) {
  const range = useMemo(() => winToRange(win), [win]);
  const [items, setItems] = useState<AAlertHistory[]>([]);
  const [total, setTotal] = useState(0);
  const [severity, setSeverity] = useState('');
  const [status, setStatus] = useState('all');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const [picked, setPicked] = useState<string | null>(null);
  // 空态要说清“为什么查不到更早的”：天数来自数据面的保留策略，取不到就不编数字。
  const [keepDays, setKeepDays] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    agentApi.storage()
      .then(s => { if (alive) setKeepDays(s.retention?.metadata_days ?? null); })
      .catch(() => { if (alive) setKeepDays(null); });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    const qs = new URLSearchParams({
      from: String(range.from), to: String(range.to), limit: '500',
    });
    if (severity) qs.set('severity', severity);
    if (status && status !== 'all') qs.set('status', status);
    let alive = true;
    setLoading(true); setErr('');
    fetch('/api/v1/alert-history?' + qs.toString())
      .then(async res => {
        if (!res.ok) throw new Error(res.status + ' ' + (await res.text()));
        return await res.json() as HistoryDoc;
      })
      .then(d => {
        if (!alive) return;
        setItems(d.items ?? []);
        setTotal(d.total ?? 0);
      })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [range.from, range.to, severity, status, tick]);

  const truncated = total > items.length;
  const keepWhy = keepDays != null
    ? `告警历史只保留最近 ${keepDays} 天（数据面保留策略）：更早的事件可能已被剪枝，查不到不等于没发生过`
    : '告警历史只保留数据面配置的最近若干天（保留策略见「存储」页），更早的事件可能已被剪枝';

  return (
    <div data-testid="alerts-history">
      <Card title="告警历史" sub={`${winLabel(win)} · 按开始时间倒序 · 共 ${total} 条`}
        right={<button className="lnk" onClick={() => setTick(t => t + 1)}>刷新</button>}>
        <div className="viewsbar" style={{ marginBottom: 8, gap: 8 }}>
          <span className="dim" style={{ fontSize: 12 }}>级别</span>
          <span data-testid="alerts-history-severity">
            <Select value={severity} onChange={v => setSeverity(v)} options={SEVERITY_OPTS} />
          </span>
          <span className="dim" style={{ fontSize: 12 }}>状态</span>
          <span data-testid="alerts-history-status">
            <Select value={status} onChange={v => setStatus(v)} options={STATUS_OPTS} />
          </span>
          <span className="spacer" />
          {truncated && <span className="dim" style={{ fontSize: 11.5 }}>只显示最近 {items.length} 条（上限 500）</span>}
        </div>

        {err ? (
          <div data-testid="alerts-history-error">
            <ErrorState msg={err} hint="历史接口失败时不展示空列表：先修好接口再看" onRetry={() => setTick(t => t + 1)} />
          </div>
        ) : loading ? (
          <div data-testid="alerts-history-skeleton"><SkeletonRows n={6} head /></div>
        ) : items.length === 0 ? (
          <div data-testid="alerts-history-empty">
            <Empty main="这个时间范围内没有告警历史"
              why={keepWhy}
              action={<button className="btn btn-ghost" onClick={() => { setSeverity(''); setStatus('all'); }}>清空筛选</button>} />
          </div>
        ) : (
          <div data-testid="alerts-history-table">
            <Table<AAlertHistory>
              dense
              rowTone={r => (r.status === 'open' ? 'bad' : undefined)}
              cols={[
                { key: 'started_ms', label: '开始', render: r => <span className="mono">{tsFull(r.started_ms)}</span> },
                {
                  key: 'duration', label: '持续',
                  render: r => r.resolved_ms > 0
                    ? <span className="mono">{durText(r.resolved_ms - r.started_ms)}</span>
                    : <span className="mono" title="还没有结束时间">{durText(Date.now() - r.started_ms)} <span className="dim">进行中</span></span>,
                },
                { key: 'severity', label: '严重度', render: r => <SeverityPill severity={r.severity} /> },
                { key: 'rule_name', label: '规则', render: r => r.rule_name || <span className="dim">—</span> },
                { key: 'service', label: '服务', render: r => r.service ? <span className="mono">{r.service}</span> : <span className="dim">—</span> },
                { key: 'status', label: '状态', render: r => <StatusPill status={r.status} /> },
              ]}
              rows={items}
              onRow={r => setPicked(r.id)}
            />
          </div>
        )}
      </Card>

      {picked && <AlertHistoryDrawer id={picked} onClose={() => setPicked(null)} />}
    </div>
  );
}

/** 详情抽屉：一条告警 + 时间线（只有 created / resolved 两个有据可查的节点）。 */
function AlertHistoryDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const [alert, setAlert] = useState<AAlertHistory | null>(null);
  const [events, setEvents] = useState<AAlertHistoryEvent[]>([]);
  const [err, setErr] = useState('');

  useEffect(() => {
    let alive = true;
    setErr(''); setAlert(null); setEvents([]);
    fetch('/api/v1/alert-history/' + encodeURIComponent(id))
      .then(async res => {
        if (!res.ok) throw new Error(res.status + ' ' + (await res.text()));
        return await res.json() as HistoryDetail;
      })
      .then(d => {
        if (!alive) return;
        setAlert(d.alert ?? null);
        setEvents(d.events ?? []);
      })
      .catch(e => { if (alive) setErr(errText(e)); });
    return () => { alive = false; };
  }, [id]);

  return (
    <Drawer title={alert?.rule_name || '告警详情'} onClose={onClose} width={520}>
      <div data-testid="alerts-history-drawer">
        {err ? (
          <ErrorState msg={err} hint="详情接口失败：抽屉里不展示半条告警" />
        ) : !alert ? (
          <SkeletonRows n={4} />
        ) : (
          <>
            <div className="row" style={{ gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
              <SeverityPill severity={alert.severity} />
              <StatusPill status={alert.status} />
              {alert.service && <span className="mono dim">{alert.service}</span>}
              {alert.env && <span className="mono dim">{alert.env}</span>}
            </div>
            <dl className="kv" style={{ padding: 0, marginBottom: 10 }}>
              <dt>告警 ID</dt><dd className="mono">{alert.id}</dd>
              <dt>规则</dt><dd>{alert.rule_name || alert.rule_id || '—'}</dd>
              <dt>开始</dt><dd className="mono">{tsFull(alert.started_ms)}</dd>
              <dt>持续</dt>
              <dd className="mono">
                {alert.resolved_ms > 0
                  ? durText(alert.resolved_ms - alert.started_ms)
                  : durText(Date.now() - alert.started_ms) + '（进行中）'}
              </dd>
              {alert.message && <><dt>详情</dt><dd>{alert.message}</dd></>}
            </dl>
            <div className="dim" style={{ fontSize: 11.5, margin: '10px 0 6px' }}>时间线</div>
            {events.length === 0 ? (
              <div className="dim" style={{ fontSize: 12 }}>没有可回放的事件</div>
            ) : (
              <div data-testid="alerts-history-timeline">
                {events.map((ev, i) => (
                  <div key={i} data-testid="alerts-history-event"
                    className="row" style={{ gap: 10, padding: '5px 0', borderTop: i ? '1px solid var(--line-2)' : undefined }}>
                    <span className="mono dim" style={{ minWidth: 170 }}>{tsFull(ev.ts_ms)}</span>
                    <span>{ev.text}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </Drawer>
  );
}
