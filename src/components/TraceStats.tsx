// 统计视图 + 火焰图：对标 Jaeger TraceStatistics / TraceFlamegraph。
// 两者共用同一份聚合（按 service × operation 分组），保证表格与图形数字一致。
import { useMemo, useState } from 'react';
import { Card, Empty, ms, nf, Table } from '../ui';
import type { Span } from '../types';

interface Agg {
  key: string; service: string; op: string; count: number;
  total: number; self: number; min: number; max: number;
}

/** 自身耗时：span 时长减去子 span 覆盖区间（与后端 self_time_ms 同义，前端重算便于聚合）。 */
function selfOf(spans: Span[]): Map<string, number> {
  const kids = new Map<string, Span[]>();
  for (const s of spans) {
    const arr = kids.get(s.parentSpanId) ?? [];
    arr.push(s); kids.set(s.parentSpanId, arr);
  }
  const out = new Map<string, number>();
  for (const s of spans) {
    const cs = kids.get(s.spanId) ?? [];
    if (!cs.length) { out.set(s.spanId, s.duration); continue; }
    // 子区间求并集，再求覆盖长度（避免重叠子 span 重复扣减）
    const iv = cs.map(c => [c.start, c.start + c.duration] as [number, number]).sort((a, b) => a[0] - b[0]);
    let covered = 0, curS = iv[0][0], curE = iv[0][1];
    for (let i = 1; i < iv.length; i++) {
      if (iv[i][0] <= curE) { curE = Math.max(curE, iv[i][1]); }
      else { covered += curE - curS; curS = iv[i][0]; curE = iv[i][1]; }
    }
    covered += curE - curS;
    out.set(s.spanId, Math.max(0, s.duration - covered));
  }
  return out;
}

export function aggregate(spans: Span[]): Agg[] {
  const self = selfOf(spans);
  const m = new Map<string, Agg>();
  for (const s of spans) {
    const key = `${s.service}\u0000${s.name}`;
    const sv = self.get(s.spanId) ?? s.duration;
    const cur = m.get(key);
    if (cur) {
      cur.count++; cur.total += s.duration; cur.self += sv;
      cur.min = Math.min(cur.min, s.duration); cur.max = Math.max(cur.max, s.duration);
    } else {
      m.set(key, { key, service: s.service, op: s.name, count: 1, total: s.duration, self: sv, min: s.duration, max: s.duration });
    }
  }
  return [...m.values()].sort((a, b) => b.self - a.self);
}

export function TraceStatsView({ spans, onFocus }: { spans: Span[]; onFocus?: (op: string) => void }) {
  const rows = useMemo(() => aggregate(spans), [spans]);
  const totalDur = rows.reduce((a, r) => a + r.total, 0);
  const totalSelf = rows.reduce((a, r) => a + r.self, 0);
  if (!spans.length) return <Empty main="没有 span" why="该链路没有可统计的数据" />;
  return (
    <Card title="按 operation 统计" sub={`${rows.length} 组 · ${spans.length} span · 数字口径与火焰图同源`}>
      <Table<Agg> dense
        initialSort={{ key: 'self', dir: 'desc' }}
        cols={[
          { key: 'service', label: '服务', render: r => <span className="mono">{r.service}</span> },
          { key: 'op', label: 'Operation', render: r => <span className="mono">{r.op}</span> },
          { key: 'count', label: 'Count', right: true, sortable: true },
          { key: 'total', label: 'Total', right: true, sortable: true, render: r => ms(r.total) },
          { key: 'avg', label: 'Avg', right: true, sortable: true, render: r => ms(r.total / r.count) },
          { key: 'min', label: 'Min', right: true, sortable: true, render: r => ms(r.min) },
          { key: 'max', label: 'Max', right: true, sortable: true, render: r => ms(r.max) },
          { key: 'self', label: '自身耗时', right: true, sortable: true, render: r => ms(r.self) },
          { key: 'selfAvg', label: '自身均值', right: true, render: r => ms(r.self / r.count) },
          { key: 'pct', label: '自身占比', right: true, render: r => `${((r.self / Math.max(1, totalSelf)) * 100).toFixed(1)}%` },
        ]}
        rows={rows}
        onRow={r => onFocus?.(r.op)} />
      <div className="dim" style={{ fontSize: 11.5, marginTop: 6 }}>
        Total 合计 {ms(totalDur)}（含重复计算，跨 span 无意义）· 自身耗时合计 {ms(totalSelf)} ≈ 链路墙钟时间
      </div>
    </Card>
  );
}

/** 火焰图：按自身耗时排序的横向冰柱（Jaeger Flamegraph 的等价表达，纯 CSS）。 */
export function FlameView({ spans, onPick }: { spans: Span[]; onPick?: (op: string) => void }) {
  const rows = useMemo(() => aggregate(spans), [spans]);
  const [sel, setSel] = useState<string>('');
  const total = rows.reduce((a, r) => a + r.self, 0) || 1;
  if (!spans.length) return <Empty main="没有 span" why="该链路没有可绘制的 span" />;
  const colors = ['#632ca6', '#006cc2', '#2f9e44', '#c2410c', '#b5179e', '#0e7490', '#7c3aed'];
  return (
    <Card title="火焰图（按自身耗时）" sub={`${rows.length} 组 · 宽度 = 该 operation 自身耗时占比 · 点一块聚焦`}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        {rows.map((r, i) => {
          const w = Math.max(0.6, (r.self / total) * 100);
          const active = sel === r.key;
          return (
            <button key={r.key} onClick={() => { setSel(r.key); onPick?.(r.op); }}
              style={{ display: 'flex', alignItems: 'center', gap: 8, border: 0, background: 'transparent', padding: 0, cursor: 'pointer', textAlign: 'left' }}>
              <span className="mono" style={{ width: 320, flex: '0 0 320px', fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {r.service}: {r.op}
              </span>
              <span style={{ flex: 1, height: 22, background: 'var(--surface-3)', borderRadius: 3, position: 'relative', outline: active ? '2px solid var(--primary)' : undefined }}>
                <span style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: `${w}%`, background: colors[i % colors.length], borderRadius: 3, opacity: active ? 1 : 0.85 }} />
              </span>
              <span className="tnum dim" style={{ width: 150, flex: '0 0 150px', fontSize: 11.5, textAlign: 'right' }}>
                {ms(r.self)} · {w.toFixed(1)}%
              </span>
              <span className="dim" style={{ width: 56, flex: '0 0 56px', fontSize: 11.5, textAlign: 'right' }}>×{nf(r.count)}</span>
            </button>
          );
        })}
      </div>
      <div className="dim" style={{ fontSize: 11.5, marginTop: 8 }}>宽度按自身耗时归一；Count 为该 operation 的 span 数（此链路内）</div>
    </Card>
  );
}
