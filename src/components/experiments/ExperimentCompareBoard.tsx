import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { Empty, ErrorState, Kpi, SkeletonRows, ms, pct, usd } from '../../ui';
import {
  mergeCompareRows, lowerScoreCols, worstRows, fmtScore, runLabel, WORST_LIMIT,
  type ComparePayload,
} from './compare';

// 输入列截断两行、hover 看全文：一条 prompt 常常几百字，不截断的话整张表被一个格子撑开，
// 每列实验的输出就挤到看不见了。
const CLAMP2: CSSProperties = {
  display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
  overflow: 'hidden', lineHeight: 1.35, wordBreak: 'break-word',
};

const fmtLatency = (v: number | null | undefined): string => (typeof v === 'number' ? ms(v) : '—');
const fmtCost = (v: number | null | undefined): string => (typeof v === 'number' ? usd(v) : '—');
const fmtRate = (v: number | null | undefined): string => (typeof v === 'number' ? pct(v * 100, 0) : '—');

/**
 * 实验对比（D2）：GET /experiments/compare?ids=…
 *
 * 三块内容：顶部 KPI（平均分 / 通过率 / 平均耗时，按所选实验顺序列出）、逐条表格
 * （左侧一道题，右侧每个实验一列，分数更低的列标 bad 色）、以及「只看分差最大的前 20 条」
 * 开关。缺的数值一律显示 —（后端给 null），不补 0：0 分会让人得出相反的结论。
 */
export function ExperimentCompareBoard({ ids }: { ids: string[] }) {
  const [data, setData] = useState<ComparePayload | null>(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);
  const [worst, setWorst] = useState(false);
  const [tick, setTick] = useState(0);
  const key = ids.join(',');

  useEffect(() => {
    if (!key) { setData(null); setErr(''); return; }
    let alive = true;
    setLoading(true);
    // 本地 fetch：对比载荷是「每实验一份 rows + agg」，agentApi.experimentCompare 的既有
    // 类型只声明了指标 summary，页面不该为了两个新字段去改共享的 api 模块。
    fetch('/api/v1/experiments/compare?ids=' + encodeURIComponent(key))
      .then(async r => {
        if (!r.ok) throw new Error((await r.text()).trim().slice(0, 200) || `HTTP ${r.status}`);
        return await r.json() as ComparePayload;
      })
      .then(j => {
        if (!alive) return;
        setData({ runs: j.runs ?? [], missing: j.missing ?? [], threshold: j.threshold ?? 0.7 });
        setErr('');
      })
      .catch(e => { if (alive) { setData(null); setErr(String((e as Error)?.message ?? e)); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [key, tick]);

  const runs = data?.runs ?? [];
  const merged = useMemo(() => mergeCompareRows(runs), [data]);
  const shown = useMemo(() => (worst ? worstRows(merged, WORST_LIMIT) : merged), [merged, worst]);

  if (!key) return <Empty main="选择两个以上实验后显示逐条对比" why="右上角多选实验（最多 4 个），左侧是同一道题，右侧每列是一个实验的输出与分数" />;
  if (err) return <ErrorState msg={'对比加载失败：' + err} onRetry={() => setTick(t => t + 1)} />;
  if (loading && runs.length === 0) return <SkeletonRows n={4} />;
  if (runs.length === 0) return <Empty main="没有可对比的实验" why="所选的实验都不存在了（可能已被删除）" />;

  const names = runs.map(runLabel).join(' / ');
  const missing = data?.missing ?? [];
  const formed = runs.length > 1;

  return (
    <>
      <div className="kpis" data-testid="dsx-kpis" style={{ marginBottom: 10 }}>
        <Kpi label="平均分" value={runs.map(r => fmtScore(r.agg?.avg_score)).join(' / ')} foot={names} />
        <Kpi label="通过率" value={runs.map(r => fmtRate(r.agg?.pass_rate)).join(' / ')} foot={`分数 ≥ ${fmtScore(data?.threshold ?? 0.7)} 记通过 · 按条计`} />
        <Kpi label="平均耗时" value={runs.map(r => fmtLatency(r.agg?.avg_latency)).join(' / ')} foot={`回放链路耗时 · 总成本 ${runs.map(r => fmtCost(r.agg?.total_cost)).join(' / ')}`} />
      </div>

      {formed && (
        <div data-testid="dsx-bars" style={{ display: 'grid', gap: 6, marginBottom: 10 }}>
          {([
            ['平均分', (r: typeof runs[number]) => (typeof r.agg?.avg_score === 'number' ? r.agg.avg_score : null), (v: number) => fmtScore(v)],
            ['通过率', (r: typeof runs[number]) => (typeof r.agg?.pass_rate === 'number' ? r.agg.pass_rate : null), (v: number) => fmtRate(v)],
          ] as const).map(([label, get, fmt]) => (
            <div key={label} className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <span className="dim" style={{ width: 48, fontSize: 11.5 }}>{label}</span>
              <div style={{ flex: 1, display: 'grid', gap: 3, minWidth: 220 }}>
                {runs.map((r, i) => {
                  const v = get(r);
                  return (
                    <div key={r.id} className="row" style={{ gap: 6 }} title={`${runLabel(r, i)} · ${v == null ? '无数据' : fmt(v)}`}>
                      <span className="dim" style={{ width: 64, fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>#{i + 1} {runLabel(r, i)}</span>
                      <div style={{ flex: 1, height: 8, background: 'var(--surface-3)', borderRadius: 4, overflow: 'hidden' }}>
                        <div style={{ width: `${Math.max(0, Math.min(100, (v ?? 0) * 100))}%`, height: '100%', background: 'var(--primary)', borderRadius: 4 }} />
                      </div>
                      <span className="mono dim" style={{ width: 52, textAlign: 'right', fontSize: 11 }}>{v == null ? '—' : fmt(v)}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="row" style={{ gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
        <Toggler on={worst} onClick={() => setWorst(w => !w)} />
        <span className="dim" style={{ fontSize: 11.5 }}>
          {worst
            ? `按行内分数极差降序，最多 ${WORST_LIMIT} 条（分数完全相同的行不进来）`
            : `共 ${merged.length} 条 · 分数更低的列标红`}
        </span>
        {missing.length > 0 && (
          <span className="dim" style={{ fontSize: 11.5 }}>已不存在（已跳过）：{missing.join('、')}</span>
        )}
      </div>

      {!formed ? (
        <Empty main="再选一个实验" why="对比至少需要两个实验：同一批题上两个变体的逐条结果才看得出差异" />
      ) : shown.length === 0 ? (
        <Empty main={`这 ${merged.length} 条里没有分数差异`} why="所有实验在这些题上得分相同；关掉「只看分差最大的」可以看全部" />
      ) : (
        <div className="tbl-wrap">
          <table className="tbl dense">
            <thead>
              <tr>
                <th style={{ width: '26%' }}>输入</th>
                {runs.map((r, i) => (
                  <th key={r.id}>
                    <span className="row" style={{ gap: 4 }}>
                      <span className="dim" style={{ fontSize: 11 }}>#{i + 1}</span>
                      {runLabel(r, i)}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map(row => {
                const lower = lowerScoreCols(row);
                return (
                  <tr key={row.key} data-testid="dsx-row">
                    <td>
                      <div style={CLAMP2} title={row.input ?? ''}>
                        {row.input ?? <span className="dim">（这条没有输入）</span>}
                      </div>
                      {row.expected && (
                        <div className="dim" style={{ fontSize: 11, marginTop: 2 }}>
                          期望：{row.expected.length > 40 ? row.expected.slice(0, 40) + '…' : row.expected}
                        </div>
                      )}
                    </td>
                    {row.cells.map((cell, i) => (
                      <td key={runs[i].id} data-testid={`dsx-col-${i}`}
                        style={{ color: lower.includes(i) ? 'var(--bad)' : undefined }}>
                        {cell ? (
                          <>
                            <div style={CLAMP2} title={cell.output ?? ''}>
                              {cell.output ?? <span className="dim">（没有输出）</span>}
                            </div>
                            <div className="dim" style={{ fontSize: 11, marginTop: 2 }}>
                              {fmtScore(cell.score)} 分 · {fmtLatency(cell.latency)} · {fmtCost(cell.cost)}
                            </div>
                          </>
                        ) : <span className="dim">未跑到这条</span>}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/** 开关：用 aria-pressed 表示状态，自动化与读屏都能读到「现在是不是只看差异最大的」。 */
function Toggler({ on, onClick }: { on: boolean; onClick: () => void }) {
  return (
    <button className={'btn ' + (on ? 'btn-primary' : 'btn-ghost')} data-testid="dsx-worst"
      aria-pressed={on} onClick={onClick}
      title="按每行分数的极差排序，只看差异最大的 20 条">
      只看分差最大的前 {WORST_LIMIT} 条
    </button>
  );
}
