// Explorer "Trace" 视图：按 trace 维度的聚合表（服务/入口操作分组），
// 展示 trace 数、错误 trace、耗时分位与最慢链路；数据来自当前 query rows
// （与 table/list 同一过滤/时间窗），点击分组可下钻到该组的链路列表。
import { useMemo } from 'react';
import { ms, nf, pct, Table } from '../../ui';
import type { TraceRow } from './traceQuery';

interface TraceGroupRow {
  key: string;
  service: string;
  name: string;
  traces: number;
  errors: number;
  error_rate: number;
  p50_ms: number;
  p95_ms: number;
  max_ms: number;
  total_cost: number;
}

function percentile(vals: number[], p: number): number {
  if (!vals.length) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx];
}

export function TraceTraceView({ rows, total, onOpen }: { rows: TraceRow[]; total: number; onOpen: (row: TraceRow) => void }) {
  const groups = useMemo<TraceGroupRow[]>(() => {
    const map = new Map<string, { service: string; name: string; rows: TraceRow[] }>();
    for (const r of rows) {
      const key = `${r.service}\u0000${r.name || '(未命名入口)'}`;
      let g = map.get(key);
      if (!g) { g = { service: r.service, name: r.name || '(未命名入口)', rows: [] }; map.set(key, g); }
      g.rows.push(r);
    }
    return [...map.entries()].map(([key, g]) => {
      const durs = g.rows.map(r => r.duration_ms);
      const errors = g.rows.reduce((a, r) => a + (r.error_count > 0 ? 1 : 0), 0);
      return {
        key, service: g.service, name: g.name, traces: g.rows.length, errors,
        error_rate: g.rows.length ? (errors / g.rows.length) * 100 : 0,
        p50_ms: percentile(durs, 50), p95_ms: percentile(durs, 95), max_ms: Math.max(0, ...durs),
        total_cost: g.rows.reduce((a, r) => a + (r.cost_usd || 0), 0),
      };
    }).sort((a, b) => b.traces - a.traces || b.p95_ms - a.p95_ms);
  }, [rows]);
  const slowest = useMemo(() => [...rows].sort((a, b) => b.duration_ms - a.duration_ms).slice(0, 8), [rows]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3" data-testid="traces-trace-view">
      <div className="sg-panel-h" style={{ marginBottom: 6 }}>
        <span className="sg-sub">Trace 聚合视图 · 当前返回 {nf(rows.length)} / 命中 {nf(total)} 条 · 按服务与入口操作分组</span>
      </div>
      <Table dense
        rows={groups as unknown as Record<string, unknown>[]}
        rowTone={r => Number(r.error_rate) > 0 ? (Number(r.error_count) > 0 ? 'warn' : 'ok') : 'ok'}
        cols={[
          { key: 'service', label: '服务', render: r => <span className="mono">{String(r.service)}</span> },
          { key: 'name', label: '入口 / 操作', render: r => String(r.name) },
          { key: 'traces', label: 'Trace 数', right: true, sortable: true, render: r => nf(Number(r.traces)) },
          { key: 'errors', label: '错误 Trace', right: true, sortable: true, render: r => nf(Number(r.errors)) },
          { key: 'error_rate', label: '错误率', right: true, sortable: true, render: r => pct(Number(r.error_rate), 2) },
          { key: 'p50_ms', label: 'P50', right: true, sortable: true, render: r => ms(Number(r.p50_ms)) },
          { key: 'p95_ms', label: 'P95', right: true, sortable: true, render: r => ms(Number(r.p95_ms)) },
          { key: 'max_ms', label: '最慢', right: true, sortable: true, render: r => ms(Number(r.max_ms)) },
        ]}
      />
      <div style={{ height: 10 }} />
      <div className="card" style={{ padding: 10 }}>
        <div className="sg-sub" style={{ marginBottom: 6 }}>Slowest traces</div>
        {slowest.length === 0 ? <div className="dim">当前没有链路</div> : slowest.map(r => (
          <button key={r.trace_id} type="button" className="row lnk" style={{ gap: 8, padding: '4px 0' }}
            data-testid="traces-trace-slowest" onClick={() => onOpen(r)}>
            <span className="mono">{r.trace_id.slice(-12)}</span>
            <span>{r.service}</span><span>{r.name}</span>
            <span style={{ marginLeft: 'auto' }} className="mono">{ms(r.duration_ms)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
