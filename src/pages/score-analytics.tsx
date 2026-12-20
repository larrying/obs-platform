// 评分分析（对齐 Langfuse score-analytics）：把「一条条列出来的评分」变成可分析视图。
// 分布（每评估器 10 档直方图）/ 两评估器相关（散点 + pearson/spearman）/ 混淆矩阵（2×2 + 三指标）。
// 所有统计都在前端由明细算出（src/components/score-analytics/model.ts），接口只用
// GET /api/v1/evaluations/scores —— 不新增后端，因此页面上的每个数字都能用明细表手算。
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { errText, useAutoRefresh, useUrlState } from '../hooks';
import { Card, Chart, Empty, ErrorState, PageWrap, Pill, SkeletonRows, TitleRow, pct, winToRange } from '../ui';
import { SCORE_LIMIT, fetchScores, type ScoreRow } from '../components/score-analytics/api';
import {
  DEFAULT_THRESHOLD, MIN_CORR_SAMPLE, distribution, evaluatorNames, pairPoints, pearson, scoresOf,
} from '../components/score-analytics/model';
import { ScoreHistogram } from '../components/score-analytics/ScoreHistogram';
import { CorrelationPanel } from '../components/score-analytics/CorrelationPanel';
import { ConfusionPanel } from '../components/score-analytics/ConfusionPanel';
import { ScoreDetailTable } from '../components/score-analytics/ScoreDetailTable';

export default function ScoreAnalytics() {
  const [sp] = useSearchParams();
  const systemParam = sp.get('namespace') ?? '';
  // win 跟随全局（顶栏是唯一真源）；评估器多选、A/B 与阈值都写进 URL，刷新/分享能还原
  const [u, setU] = useUrlState({ win: '6h', ev: '', a: '', b: '', t: String(DEFAULT_THRESHOLD) });
  const win = u.win;

  const [rows, setRows] = useState<ScoreRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [reload, setReload] = useState(0);
  // 手动刷新（本页按钮 / 顶栏刷新 / r 快捷键）与 30s 定时刷新共用同一次重取
  const autoTick = useAutoRefresh(30_000);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr('');
    fetchScores(win, { namespace: systemParam || undefined })
      .then(r => { if (!alive) return; setRows(r.scores); setTotal(r.total); })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [win, systemParam, reload, autoTick]);

  const names = useMemo(() => evaluatorNames(rows), [rows]);
  // 多选的 URL 表示：逗号分隔的评估器名；未写过该参数时默认全选（空 = 用户全不选，见下）
  const selected = useMemo(
    () => (u.ev ? u.ev.split(',').filter(x => names.includes(x)) : names),
    [u.ev, names],
  );

  // 首次拿到数据时把默认选择写进 URL：默认 = 全部选中、A/B = 前两个评估器。
  // 只做一次 —— 之后用户把评估器全部取消时，「空」就是真的空，不会被这段又填回去。
  const inited = useRef(false);
  useEffect(() => {
    if (inited.current || !names.length) return;
    inited.current = true;
    const patch: { ev?: string; a?: string; b?: string } = {};
    if (!u.ev) patch.ev = names.join(',');
    if (!u.a) patch.a = names[0];
    if (!u.b && names[1]) patch.b = names[1];
    if (Object.keys(patch).length) setU(patch);
  }, [names, u.ev, u.a, u.b, setU]);

  const toggle = (name: string) => {
    const next = selected.includes(name) ? selected.filter(x => x !== name) : [...selected, name];
    setU({ ev: next.join(',') });
  };
  const selectAll = () => setU({ ev: names.join(',') });

  // A / B 只能是当前选中的评估器：URL 里的旧值失效时回落到前两个，避免面板互相矛盾
  const a = u.a && selected.includes(u.a) ? u.a : (selected[0] ?? '');
  const b = u.b && selected.includes(u.b) && u.b !== a ? u.b : (selected.find(x => x !== a) ?? '');
  const pairs = useMemo(() => pairPoints(rows, a, b), [rows, a, b]);

  const histograms = useMemo(
    () => selected.map(name => ({ name, scores: scoresOf(rows, name) })),
    [selected, rows],
  );
  const visibleRows = useMemo(() => rows.filter(r => selected.includes(r.evaluator)), [rows, selected]);
  const truncated = total > rows.length;
  // 统计摘要（Langfuse Score Analytics V2 StatisticsCard）：每个评估器的 n / 均分 / 中位数 / 低分率 / 通过率。
  const threshold = parseFloat(String(u.t)) || DEFAULT_THRESHOLD;
  const summaries = useMemo(() => selected.map(name => {
    const list = rows.filter(r => r.evaluator === name);
    const scores = list.map(r => r.score);
    const d = distribution(scores);
    const passed = list.filter(r => r.score >= (r.threshold ?? threshold)).length;
    return {
      name, n: d.n, mean: d.mean, median: d.median, lowRate: d.lowRate,
      passRate: list.length ? passed / list.length : null,
    };
  }), [rows, selected, threshold]);
  // 时间趋势（Langfuse TimelineChartCard）：窗口内 12 个桶，每个评估器一条平均分曲线。
  const timeline = useMemo(() => {
    const range = winToRange(win);
    const BUCKETS = 12;
    const step = Math.max(60_000, Math.ceil((range.to - range.from) / BUCKETS));
    const out: { name: string; points: { ts: number; value: number }[] }[] = [];
    for (const name of selected) {
      const acc: { sum: number; n: number }[] = Array.from({ length: BUCKETS }, () => ({ sum: 0, n: 0 }));
      for (const r of rows) {
        if (r.evaluator !== name || !r.ts_ms) continue;
        const i = Math.floor((r.ts_ms - range.from) / step);
        if (i < 0 || i >= BUCKETS) continue;
        acc[i].sum += r.score; acc[i].n += 1;
      }
      const points = acc.map((b, i) => ({ ts: range.from + i * step, value: b.n ? b.sum / b.n : NaN }))
        .filter(p => Number.isFinite(p.value));
      if (points.length) out.push({ name, points });
    }
    return out;
  }, [rows, selected, win]);
  // 交叉热力图（Langfuse HeatmapCard）：评估器两两配对的皮尔逊 r + 共同样本数。
  const heatmap = useMemo(() => {
    const names = selected.length > 12 ? selected.slice(0, 12) : selected;
    const rowsH = names.map(a => ({
      a,
      cells: names.map(b => {
        if (a === b) return { r: null as number | null, n: rows.filter(r => r.evaluator === a).length, self: true };
        const pts = pairPoints(rows, a, b);
        const r = pts.length >= MIN_CORR_SAMPLE ? pearson(pts.map(p => p.a), pts.map(p => p.b)) : null;
        return { r, n: pts.length, self: false };
      }),
    }));
    return { names, rows: rowsH };
  }, [rows, selected]);

  const chip = (name: string) => {
    const on = selected.includes(name);
    return (
      <button key={name} className="btn" aria-pressed={on} title={on ? `隐藏 ${name}` : `显示 ${name}`}
        style={{
          height: 22, fontSize: 11.5, padding: '0 7px', flexShrink: 0,
          ...(on ? { borderColor: 'var(--primary)', color: 'var(--primary)', background: 'rgba(0,108,194,.08)' } : { color: 'var(--t3)' }),
        }}
        onClick={() => toggle(name)}>{name}</button>
    );
  };

  return (
    <PageWrap>
      <div data-testid="sa-page" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <div className="page-header">
          <TitleRow
            title="评分分析"
            actions={undefined}
          />
        </div>

        {/* 工具条固定 40px：评估器多选（左）· 时间窗只读标签 + 条数 + 刷新（右） */}
        <div className="toolbar" style={{ height: 40, gap: 6, overflowX: 'auto', flexWrap: 'nowrap' }}>
          <span className="dim" style={{ flexShrink: 0 }}>评估器</span>
          {names.map(chip)}
          {names.length > 0 && (
            <button className="btn btn-ghost" style={{ height: 22, fontSize: 11.5, flexShrink: 0 }}
              onClick={selectAll} title="全部选中">全选</button>
          )}
          <span className="spacer" />
          <span className="dim" style={{ flexShrink: 0 }}>{visibleRows.length === rows.length ? `${rows.length} 条评分` : `${visibleRows.length}/${rows.length} 条评分`}</span>
          {truncated && <Pill state="warn">仅显示最新 {rows.length}/{total} 条</Pill>}
          <button className="btn" style={{ height: 24, flexShrink: 0 }} onClick={() => setReload(v => v + 1)}>刷新</button>
        </div>

        <div className="pad fill" style={{ flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 10 }}>
          {err ? (
            <Card title="加载失败"><ErrorState msg={err} onRetry={() => setReload(v => v + 1)} /></Card>
          ) : loading && rows.length === 0 ? (
            <Card title="评分分布"><SkeletonRows n={4} /></Card>
          ) : rows.length === 0 ? (
            <div data-testid="sa-empty">
              <Card title="评分分析">
                <Empty main="当前时间窗没有评分" why="当前时间窗内没有评分；换个时间窗，或先运行一次评估器。" />
              </Card>
            </div>
          ) : histograms.length === 0 ? (
            /* 用户把评估器全部取消：面板没有可分析的样本，明确说出来并提供一键还原 */
            <Card title="评分分析">
              <Empty main="没有选中评估器" why={`窗口内有 ${rows.length} 条评分、${names.length} 个评估器，但都已取消勾选。`}
                action={<button className="btn" onClick={selectAll}>全选</button>} />
            </Card>
          ) : (
            <>
              <Card title="统计摘要" sub="各评估器窗口内样本 · 均分 / 中位数 / 低分率（<0.5）/ 阈值通过率">
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 8 }}>
                  {summaries.map(s => (
                    <div key={s.name} className="kpi" style={{ padding: '8px 10px', minHeight: 78 }}>
                      <div className="kpi-label mono" title={s.name} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.name}</div>
                      <div className="kpi-value">{s.mean == null ? '—' : s.mean.toFixed(2)}</div>
                      <div className="dim" style={{ fontSize: 11.5, lineHeight: 1.55 }}>
                        n={s.n} · 中位 {s.median == null ? '—' : s.median.toFixed(2)}
                        <br />
                        低分 {s.lowRate == null ? '—' : pct(s.lowRate * 100, 1)} · 通过 {s.passRate == null ? '—' : pct(s.passRate * 100, 1)}
                      </div>
                    </div>
                  ))}
                </div>
              </Card>

              <Card title="分数时间趋势" sub="窗口 12 桶 · 每个评估器一条平均分曲线">
                {timeline.length === 0 ? <Empty main="窗口内没有带时间戳的评分" why="评分写入后会带 ts_ms；时间窗内样本不足时显示为空" /> : (
                  <Chart height={170} range={winToRange(win)} series={timeline.map(l => ({ name: l.name, points: l.points }))} />
                )}
              </Card>

              <Card title="评估器交叉热力图" sub="两两配对的皮尔逊 r（样本 ≥ 10 才计算）；蓝=正相关，红=负相关">
                {heatmap.names.length < 2 ? <Empty main="至少需要两个评估器" why="热力图展示评估器两两之间的分数相关性" /> : (
                  <>
                    {heatmap.rows.some(row => row.cells.some(c => !c.self && c.n >= MIN_CORR_SAMPLE && c.r == null)) && (
                      <div className="dim" style={{ fontSize: 11.5, marginBottom: 8 }}>
                        部分评估器组合的分数为常量，无法计算皮尔逊相关系数；单元格里的 n 表示配对样本数。
                      </div>
                    )}
                    <div style={{ overflowX: 'auto' }}>
                    <table className="tbl dense" data-testid="sa-heatmap" style={{ tableLayout: 'fixed', minWidth: 120 + heatmap.names.length * 86 }}>
                      <thead>
                        <tr>
                          <th style={{ width: 120 }}>A \ B</th>
                          {heatmap.names.map(n => <th key={n} className="mono" style={{ fontSize: 11 }} title={n}>{n.length > 11 ? n.slice(0, 10) + '…' : n}</th>)}
                        </tr>
                      </thead>
                      <tbody>
                        {heatmap.rows.map(row => (
                          <tr key={row.a}>
                            <th className="mono" style={{ fontSize: 11, textAlign: 'left', padding: '0 8px' }} title={row.a}>{row.a.length > 15 ? row.a.slice(0, 14) + '…' : row.a}</th>
                            {row.cells.map((c, j) => {
                              const color = c.self ? 'var(--surface-3)' : c.r == null ? 'transparent' : c.r >= 0 ? `rgba(0,108,194,${Math.min(0.75, Math.abs(c.r) * 0.75)})` : `rgba(210,60,60,${Math.min(0.75, Math.abs(c.r) * 0.75)})`;
                              return (
                                <td key={j} title={c.self
                                  ? `${row.a} 自身（n=${c.n}）`
                                  : `${row.a} × ${heatmap.names[j]} · n=${c.n}${c.r != null
                                    ? ' · r=' + c.r.toFixed(3)
                                    : c.n >= MIN_CORR_SAMPLE ? ' · 分数恒定，无法计算相关系数' : ' · 样本不足'}`}
                                  style={{ textAlign: 'center', background: color, fontVariantNumeric: 'tabular-nums', fontSize: 11.5, color: !c.self && c.r != null && Math.abs(c.r) > 0.55 ? '#fff' : undefined }}>
                                  {c.self ? '—' : c.r == null ? <span className="dim">{c.n ? `n=${c.n}` : '—'}</span> : <span className="mono">{c.r.toFixed(2)}</span>}
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    </div>
                  </>
                )}
              </Card>

              <Card
                title="分数分布"
                sub={truncated ? `窗口内共 ${total} 条，仅分析最新 ${rows.length} 条（最多 ${SCORE_LIMIT} 条）` : '各评估器 10 档分布（0–1）'}
              >
                <div className="grid3">
                  {histograms.map(h => <ScoreHistogram key={h.name} evaluator={h.name} scores={h.scores} />)}
                </div>
              </Card>

              {selected.length < 2 ? (
                <Card title="两评估器相关 / 混淆矩阵">
                  <Empty main="至少要有两个评估器" why={`相关性要两个评估器的分数配对；当前只选中 ${selected.length} 个。`} />
                </Card>
              ) : (
                /* 宽屏两列、窄屏一列：1100px 窗口的内容区只有 ~830px，写死的 minmax(520px, 1fr)
                   会让单列面板比两列时的单张卡片宽一倍（同一页布局跳变）。min(100%, 520px) 把最小轨宽
                   再夹到容器宽度以内：窗口更窄（内容区 < 520px）时也不会横向溢出。 */
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 520px), 1fr))', gap: 12 }}>
                  <CorrelationPanel
                    points={pairs}
                    nameA={a}
                    nameB={b}
                    names={selected}
                    onA={v => setU({ a: v })}
                    onB={v => setU({ b: v })}
                  />
                  <ConfusionPanel
                    points={pairs}
                    nameA={a}
                    nameB={b}
                    thresholdText={u.t}
                    onThreshold={v => setU({ t: v })}
                  />
                </div>
              )}

              <Card
                title="评分明细"
                sub={`${visibleRows.length} 条 · 点表头排序，点行打开链路 · 相关性与混淆矩阵基于同一批配对样本（配对 ${pairs.length} 条；至少 ${MIN_CORR_SAMPLE} 条才计算系数）`}
              >
                <ScoreDetailTable rows={visibleRows} />
              </Card>
            </>
          )}
        </div>
      </div>
    </PageWrap>
  );
}
