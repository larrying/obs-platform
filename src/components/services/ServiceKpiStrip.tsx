// 服务详情 · 概览顶部的指标条（SigNoz Service Overview 那一排）。
// 全部数字来自 GET /api/v1/apm/services/{name}/overview，不从前端别的口径再算一遍：
//   请求/秒、错误率、P50/P90/P99、Apdex 都是接口给的值，页面只做格式化。
//
// 两条不能忘的前提：
//   1. 窗口内没有请求时接口回的是 0（total=0），0 不是「健康」也不是「0 毫秒」，
//      所以这里显示「—」并在右侧说明原因，绝不把 0 画成真实测量值。
//   2. Apdex 离开阈值 T 就没有意义，所以 T 必须跟着数值一起出现（svc-apdex-t）。
import type { ReactNode } from 'react';
import { ms, nf, pct } from '../../ui';
import { serviceHealth } from './health';
import { useServiceMetrics } from './useServiceApm';

/** 指标条里一格：标签在上、数值在下，脚注放口径（T=…ms / 请求数）。 */
function Cell({ label, value, foot, title, testid, tone, last }: {
  label: string; value: string; foot?: ReactNode; title?: string; testid?: string;
  tone?: 'warn' | 'bad'; last?: boolean;
}) {
  const color = tone === 'bad' ? 'var(--bad)' : tone === 'warn' ? 'var(--warn)' : 'var(--t1)';
  return (
    <div data-testid={testid} title={title}
      style={{ display: 'flex', flexDirection: 'column', gap: 1, padding: '4px 12px', minWidth: 92, borderRight: last ? undefined : '1px solid var(--line)' }}>
      <span style={{ color: 'var(--t3)' }}>{label}</span>
      <span style={{ fontSize: 16, fontWeight: 600, lineHeight: 1.25, fontVariantNumeric: 'tabular-nums', color }}>{value}</span>
      {foot && <span style={{ color: 'var(--t3)' }}>{foot}</span>}
    </div>
  );
}

/** 接口给的是浮点：0 显示成 "0"，很小但非零的值保留两位有效数字（不四舍五入成 0）。 */
function rpsText(v: number): string {
  if (!(v > 0)) return '0';
  if (v >= 10) return v.toFixed(1);
  if (v >= 1) return v.toFixed(2);
  if (v >= 0.01) return v.toFixed(3);
  return v.toPrecision(2);
}

const APDEX_TITLE =
  'Apdex（T = 阈值毫秒）：satisfied = 耗时 ≤ T，tolerating = T < 耗时 ≤ 4T，其余为 frustrated；' +
  'apdex = (satisfied + tolerating/2) / total，取值 0~1，越大越好。';

export function ServiceKpiStrip({ name, win }: { name: string; win: string }) {
  const [state, retry] = useServiceMetrics(name, win);
  const d = state.data;
  // total=0：接口回的是全 0，代表「窗口内没有请求」，不是「错误率 0%、延迟 0ms、Apdex 满分」
  const noReq = !!d && d.total === 0;
  const known = d && !noReq;
  const val = (v: number | null | undefined, fmt: (x: number) => string) => (known && v !== null && v !== undefined ? fmt(v) : '—');
  const t = d?.apdex_t_ms ?? 500;
  const health = known ? serviceHealth(d.error_rate_pct) : 'ok';
  const errTone = health === 'ok' ? undefined : health;

  const items: { key: string; label: string; value: string; foot?: ReactNode; title: string; testid?: string; tone?: 'warn' | 'bad' }[] = [
    {
      key: 'rps', label: 'RPS（请求/秒）', value: val(d?.rps, rpsText),
      foot: d ? `${nf(d.total)} 个请求` : undefined,
      title: '窗口内的链路数 ÷ 窗口秒数，取自接口 rps',
    },
    {
      key: 'err', label: '错误率', value: val(d?.error_rate_pct, v => pct(v, 2)), tone: errTone,
      title: '错误链路数 ÷ 链路数 × 100（error_count > 0 即错误链路），取自接口 error_rate_pct',
    },
    { key: 'p50', label: 'P50', value: val(d?.p50_ms, ms), title: '请求（链路）耗时的最近秩 P50，取自接口 p50_ms' },
    { key: 'p90', label: 'P90', value: val(d?.p90_ms, ms), title: '请求（链路）耗时的最近秩 P90，取自接口 p90_ms' },
    { key: 'p99', label: 'P99', value: val(d?.p99_ms, ms), title: '请求（链路）耗时的最近秩 P99，取自接口 p99_ms' },
    {
      key: 'apdex', label: 'Apdex', value: known ? d.apdex.toFixed(2) : '—',
      foot: <span data-testid="svc-apdex-t">T={t}ms</span>, testid: 'svc-apdex', title: APDEX_TITLE,
    },
  ];

  return (
    <div data-testid="svc-kpis" className="row"
      style={{ gap: 0, alignItems: 'stretch', flexWrap: 'wrap', border: '1px solid var(--line)', borderRadius: 'var(--r)', background: 'var(--surface)', marginBottom: 10, overflow: 'hidden' }}>
      {items.map((it, i) => (
        <Cell key={it.key} label={it.label} value={it.value} foot={it.foot} title={it.title}
          testid={it.testid} tone={it.tone} last={i === items.length - 1} />
      ))}
      <div className="row" style={{ gap: 6, marginLeft: 'auto', padding: '4px 10px', color: 'var(--t3)', alignSelf: 'center', textAlign: 'right' }}>
        {state.error ? (
          <>
            <span data-testid="svc-kpis-error" style={{ color: 'var(--bad)', maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis' }}
              title={state.error}>指标取数失败：{state.error}</span>
            <button className="btn" data-testid="svc-kpis-retry" onClick={retry}>重试</button>
          </>
        ) : state.loading && !d ? (
          <span>指标取数中…</span>
        ) : noReq ? (
          <span title={`${name} 在 ${win} 内没有链路，接口回的是全 0，这里留空而不是画 0`}>
            {win} 内没有请求，指标留空
          </span>
        ) : (
          <span title={`数字全部来自 GET /api/v1/apm/services/${name}/overview`}>{`取自 /api/v1/apm/services/${name}/overview`}</span>
        )}
      </div>
    </div>
  );
}
