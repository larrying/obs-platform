// 服务详情 · 外部调用 / 数据库调用（SigNoz 的 External Calls 与 DB Calls 两个 tab）。
// 数据来自 GET /api/v1/apm/services/{name}/calls?kind=external|db，按 target 汇总：
//   external → target = peer.service / rpc.service / net.peer.name 的第一个非空值
//   db       → target = db.system（缺失时后端归到 unknown，不丢）
//
// 空态必须说清「为什么空」：这两个 tab 空掉几乎总是 SDK 没接（没有 peer.service /
// db.system 属性），而不是服务没调用——把这句话写出来，用户才知道下一步该去接埋点。
import { useNavigate } from 'react-router-dom';
import { Card, Empty, ms, nf, pct, SkeletonRows } from '../../ui';
import { serviceHealth } from './health';
import { useServiceCalls, type ServiceCallKind, type ServiceCallRow } from './useServiceApm';
import { ensureLlmTraceFilter, traceListPath, type SurfaceProfile } from '../../lib/surfaceRoutes';

const COPY: Record<ServiceCallKind, {
  title: string;
  emptyMain: string;
  emptyWhy: string;
}> = {
  external: {
    title: '外部调用（External Calls）',
    emptyMain: '窗口内没有外部调用',
    emptyWhy: '该窗口内没有 peer.service / rpc.service / net.peer.name 属性，可能未接入这类 SDK'
      + '（HTTP / gRPC 客户端插桩）。没有这些属性的 span 无法归属到某个对端。',
  },
  db: {
    title: '数据库调用（DB Calls）',
    emptyMain: '窗口内没有数据库调用',
    emptyWhy: '该窗口内没有 db.system 属性，可能未接入这类 SDK（SQL / Redis 等客户端插桩）。'
      + '缺 db.system 但带 db.statement 的 span 会归到 unknown，这里一条都没有说明窗口内没有任何 db span。',
  },
};

export function ServiceCallsPanel({ name, win, kind, profile = 'apm' }: { name: string; win: string; kind: ServiceCallKind; profile?: SurfaceProfile }) {
  const nav = useNavigate();
  const copy = COPY[kind];
  const [state, retry] = useServiceCalls(name, win, kind);
  const source = `GET /api/v1/apm/services/${name}/calls?kind=${kind}`;
  // rows 后端恒为数组（无匹配是 []），这里再兜一层：接口异常时给空态而不是渲染崩
  const rows = state.data?.rows ?? [];
  const sub = `${name} · ${win} · ${state.data ? `${nf(state.data.total)} 次调用 / ${rows.length} 个目标` : source}`;

  return (
    <Card title={copy.title} sub={sub}>
      {state.error ? (
        <div className="empty err-state" data-testid="svc-calls-error">
          <div className="e-main">{copy.title}加载失败</div>
          <div className="e-why mono" style={{ maxWidth: 620, wordBreak: 'break-all' }}>{state.error}</div>
          <div className="e-why" style={{ fontSize: 11.5 }}>{source}</div>
          <button className="btn" data-testid="svc-calls-retry" onClick={retry}>重试</button>
        </div>
      ) : state.loading && !state.data ? (
        <SkeletonRows n={5} />
      ) : rows.length === 0 ? (
        <div data-testid="svc-calls-empty">
          <Empty
            main={copy.emptyMain}
            why={`${copy.emptyWhy}换一个更长的时间窗再确认；若链路里确实有这类调用，先补插桩。`}
            action={<div className="row" style={{ gap: 8 }}>
              <button className="btn btn-primary" onClick={() => nav(traceListPath(profile) + '?filter=' + encodeURIComponent(profile === 'llm' ? ensureLlmTraceFilter(`service:${name}`) : `service:${name}`))}>去链路探索</button>
              <button className="btn" onClick={() => nav('/datasources')}>看数据源接入</button>
            </div>}
          />
        </div>
      ) : (
        // 表头/表体用与 ui.Table 同样的 tbl dense 类，行上挂 svc-calls-row-<target> 供测试点名
        <div className="tbl-wrap">
          <table className="tbl dense" data-testid="svc-calls-table">
            <thead>
              <tr>
                <th title={kind === 'db' ? 'db.system（缺失时后端归到 unknown）' : 'peer.service / rpc.service / net.peer.name 的第一个非空值'}>目标</th>
                <th className="num">调用数</th>
                <th className="num">错误率</th>
                <th className="num">P50</th>
                <th className="num">P99</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r: ServiceCallRow) => {
                const health = serviceHealth(r.error_rate_pct);
                return (
                  <tr key={r.target} data-testid={`svc-calls-row-${r.target}`}
                    className={health === 'ok' ? undefined : 't-' + health}>
                    <td className="mono">{r.target}</td>
                    <td className="num">{nf(r.count)}</td>
                    <td className="num">{pct(r.error_rate_pct, 2)}</td>
                    <td className="num">{r.count > 0 && r.p50_ms !== null ? ms(r.p50_ms) : '—'}</td>
                    <td className="num">{r.count > 0 && r.p99_ms !== null ? ms(r.p99_ms) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="dim" style={{ padding: '6px 2px' }}>
            按调用数降序（接口顺序）· 错误率 = 错误 span 数 ÷ 该目标调用数 · 分位为最近秩，不插值
          </div>
        </div>
      )}
    </Card>
  );
}
