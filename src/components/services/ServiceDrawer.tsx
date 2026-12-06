// 服务列表的右侧抽屉：一眼看概览 + 三个快捷入口（链路 / 日志 / 依赖）。
// 对齐 docs/design-system.md §3.3：点行不跳页，Esc 关闭，URL 带 ?activeId=。
// 抽屉里的数字全部来自列表已经取到的接口结果，只额外取一次该服务的 /series 画流量曲线。
import { useEffect, useState } from 'react';
import { agentApi, type SeriesPoint } from '../../data/agentApi';
import { Chart, Drawer, nf, pct, Pill, p95Text, SkeletonRows, usd } from '../../ui';
import { lastSeenText, lastSeenTitle } from './format';
import { SERVICE_HEALTH_LABEL, serviceHealth } from './health';
import type { ServiceRowView } from './serviceRows';

/** 抽屉的三个快捷入口：路由由页面决定，抽屉只负责发出意图。 */
export type ServiceQuickTarget = 'traces' | 'logs' | 'deps';

const QUICK_LABEL: Record<ServiceQuickTarget, string> = {
  traces: '链路',
  logs: '日志',
  deps: '依赖',
};

export function ServiceDrawer({ view, win, onClose, onQuick }: {
  view: ServiceRowView;
  win: string;
  onClose: () => void;
  onQuick: (target: ServiceQuickTarget) => void;
}) {
  const [series, setSeries] = useState<SeriesPoint[]>([]);
  const [loading, setLoading] = useState(true);
  // 曲线接口失败不能伪装成「窗口内没有链路」：空数据与错误是两件事，各给各的文案
  const [seriesErr, setSeriesErr] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    agentApi.series(win, { service: view.name, scope: 'trace' })
      .then(r => { if (alive) { setSeries(r.series ?? []); setSeriesErr(''); } })
      .catch(e => { if (alive) { setSeries([]); setSeriesErr(e instanceof Error ? e.message : String(e)); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [view.name, win, retry]);

  const health = serviceHealth(view.errRate);
  const stats: [string, string, string?][] = [
    ['请求数', nf(view.count), `${win} · 链路口径`],
    ['错误率', pct(view.errRate, 2), `${nf(view.errors)} 条失败`],
    ['P95', p95Text(view.p95, win)],
    ['依赖数', view.deps ? String(view.deps) : '—', view.peers.slice(0, 6).join('、')],
    ['最后出现', lastSeenText(view.lastSeen), lastSeenTitle(view.lastSeen)],
    ['LLM 调用/成本', view.llmCalls ? `${nf(view.llmCalls)} · ${usd(view.costUsd)}` : '—', view.models.slice(0, 4).join('、')],
  ];

  return (
    <Drawer title={<span className="row" style={{ gap: 8 }}>{view.name}<Pill state={health}>{SERVICE_HEALTH_LABEL[health]}</Pill></span>} onClose={onClose} width={560}>
      <div data-testid="service-drawer" style={{ padding: 16 }}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 12 }}>
          {stats.map(([label, value, foot]) => (
            <div key={label} style={{ border: '1px solid var(--line)', borderRadius: 6, padding: '6px 8px' }}>
              <div className="dim" style={{ fontSize: 11.5 }}>{label}</div>
              <div className="mono" style={{ fontSize: 15, fontWeight: 600 }} title={foot}>{value}</div>
              {foot && <div className="dim clamp1" style={{ fontSize: 11 }}>{foot}</div>}
            </div>
          ))}
        </div>

        <div style={{ marginBottom: 12 }}>
          {loading ? <SkeletonRows n={3} /> : seriesErr ? (
            <div className="row" style={{ gap: 8, alignItems: 'center' }}>
              <span className="dim" style={{ fontSize: 12 }}>流量曲线加载失败：{seriesErr}</span>
              <button className="btn" onClick={() => setRetry(r => r + 1)}>重试</button>
            </div>
          ) : series.length === 0 ? (
            <div className="dim" style={{ fontSize: 12 }}>窗口内没有该服务的链路，画不出流量曲线</div>
          ) : (
            <Chart height={132} series={[
              { name: '请求数', points: series.map(p => ({ ts: p.ts_ms, value: p.count })) },
              { name: '错误数', points: series.map(p => ({ ts: p.ts_ms, value: p.errors })) },
            ]} />
          )}
        </div>

        <div className="dim" style={{ fontSize: 11.5, marginBottom: 6 }}>快捷入口</div>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          {(Object.keys(QUICK_LABEL) as ServiceQuickTarget[]).map(target => (
            <button key={target} className="btn" data-testid={`drawer-quick-${target}`} onClick={() => onQuick(target)}>
              {QUICK_LABEL[target]}<span className="nx-ar">→</span>
            </button>
          ))}
        </div>
        {view.peers.length > 0 && (
          <div className="dim" style={{ fontSize: 11.5, marginTop: 12 }}>
            依赖对端：{view.peers.map(p => <span key={p} className="mono" style={{ marginRight: 8 }}>{p}</span>)}
          </div>
        )}
        {view.models.length > 0 && (
          <div className="dim" style={{ fontSize: 11.5, marginTop: 4 }}>
            模型：{view.models.map(m => <span key={m} className="mono" style={{ marginRight: 8 }}>{m}</span>)}
          </div>
        )}
      </div>
    </Drawer>
  );
}
