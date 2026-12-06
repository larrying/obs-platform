// 服务详情「概览 / 指标」两个 tab 共用的 RED 数据：一次 /breakdown（取本服务那一行）
// + 一次 /series（该服务的分桶）。两个 tab 各自取一次、各自有错误块，互不污染：
// 概览挂了不该让指标 tab 也空着。
import { useEffect, useState } from 'react';
import { errText } from '../../hooks';
import { agentApi, type Row, type SeriesPoint } from '../../data/agentApi';
import { winMs } from '../../ui';

export interface ServiceRed {
  /** 本服务在 /breakdown 里的那一行；窗口内没有流量时为 null */
  row: Row | null;
  series: SeriesPoint[];
  loading: boolean;
  error: string;
}

export function useServiceRed(win: string, name: string) {
  const [state, setState] = useState<ServiceRed>({ row: null, series: [], loading: true, error: '' });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    setState(s => ({ ...s, loading: true }));
    Promise.all([
      agentApi.breakdown(win, 'service', { scope: 'trace' }),
      agentApi.series(win, { service: name, scope: 'trace' }),
    ]).then(([b, s]) => {
      if (!alive) return;
      setState({
        row: (b.rows ?? []).find(r => r.key === name) ?? null,
        series: s.series ?? [],
        loading: false,
        error: '',
      });
    }).catch(e => {
      if (alive) setState(s => ({ ...s, loading: false, error: errText(e) }));
    });
    return () => { alive = false; };
  }, [win, name, tick]);
  return [state, () => setTick(t => t + 1)] as const;
}

/** 分桶里的分位数按桶内请求数加权：空桶会把简单平均拉低。 */
export function weightedPercentile(series: SeriesPoint[], key: 'p50' | 'p95' | 'p99'): number {
  const total = series.reduce((a, p) => a + p.count, 0);
  if (!total) return 0;
  return series.reduce((a, p) => a + Number(p[key] ?? 0) * p.count, 0) / total;
}

/** 每窗口请求数（不是每秒）：服务页 KPI 与表格都用「请求 / 窗口」并标清口径。 */
export function throughputPerSec(series: SeriesPoint[], win: string): number {
  const span = winMs(win);
  const total = series.reduce((a, p) => a + p.count, 0);
  return span > 0 ? total / (span / 1000) : 0;
}
