// 服务详情 · 操作：端点级 RED（Datadog 的 Resources / SigNoz 的 Operations）。
// 数据取自 GET /api/v1/apm/services/{name}/operations（span 名称聚合）。
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { errText } from '../../hooks';
import type { Row } from '../../data/agentApi';
import { apmApi } from '../../data/apmApi';
import { Card, Empty, ErrorState, nf, pct, p95Text, SkeletonRows, Table, usd } from '../../ui';
import { ensureLlmTraceFilter, traceListPath, type SurfaceProfile } from '../../lib/surfaceRoutes';

export function ServiceOperationsPanel({ name, win, profile = 'apm' }: { name: string; win: string; profile?: SurfaceProfile }) {
  const tracePath = traceListPath(profile);
  const traceFilter = (suffix = '') => profile === 'llm' ? ensureLlmTraceFilter(`service:${name}${suffix}`) : `service:${name}${suffix}`;
  const nav = useNavigate();
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    apmApi.serviceOperations(name, win)
      .then(r => {
        if (!alive) return;
        const items = (r.items ?? []).map((x: Record<string, unknown>) => ({
          key: String(x.name ?? ''), count: Number(x.count ?? 0), errors: Number(x.error_count ?? 0),
          p95: Number(x.p95_ms ?? 0), tokens: Number(x.tokens ?? 0), cost_usd: Number(x.cost_usd ?? 0),
        })) as unknown as Row[];
        setRows(items); setError('');
      })
      .catch(e => { if (alive) setError(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [win, name, retry]);

  if (error) return <ErrorState msg={error} onRetry={() => setRetry(r => r + 1)} hint="操作取自 /api/v1/apm/services/{name}/operations" />;
  if (loading) return <SkeletonRows n={6} />;

  return (
    <Card title="操作（Endpoint / Span 名称）" sub={`${name} · ${rows.length} 个端点 · 按 span 名称聚合`}>
      {rows.length === 0 ? (
        <Empty
          main="窗口内没有端点数据"
          why={`${name} 在 ${win} 内没有 span；换个时间范围或确认上报。`}
          action={<button className="btn" onClick={() => nav(tracePath + '?filter=' + encodeURIComponent(traceFilter()))}>去链路探索</button>}
        />
      ) : (
        <Table<Row>
          dense
          rows={rows}
          rowTone={r => (r.count && r.errors / r.count > 0.12 ? 'bad' : r.errors > 0 ? 'warn' : 'ok')}
          onRow={r => nav(tracePath + '?filter=' + encodeURIComponent(traceFilter(` name:${r.key}`)))}
          cols={[
            { key: 'key', label: '端点', render: r => <span className="mono">{r.key}</span> },
            { key: 'count', label: '请求', right: true, sortable: true, render: r => nf(r.count) },
            { key: 'errors', label: '错误率', right: true, sortable: true, render: r => pct(r.count ? (r.errors / r.count) * 100 : 0, 2) },
            { key: 'p95', label: 'P95', right: true, sortable: true, render: r => p95Text(r.p95, win) },
            { key: 'tokens', label: 'Token', right: true, sortable: true, render: r => nf(r.tokens ?? 0) },
            { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => usd(r.cost_usd ?? 0) },
          ]}
        />
      )}
    </Card>
  );
}
