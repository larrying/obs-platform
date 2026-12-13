// 评分分析（对齐 Langfuse score-analytics）：把「一条条列出来的评分」变成可分析视图。
// 分布（每评估器 10 档直方图）/ 两评估器相关（散点 + pearson/spearman）/ 混淆矩阵（2×2 + 三指标）。
// 所有统计都在前端由明细算出（src/components/score-analytics/model.ts），接口只用
// GET /api/v1/evaluations/scores —— 不新增后端，因此页面上的每个数字都能用明细表手算。
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { errText, useAutoRefresh, useUrlState } from '../hooks';
import { Card, Empty, ErrorState, PageWrap, Pill, SkeletonRows, TitleRow, winLabel } from '../ui';
import { SCORE_LIMIT, fetchScores, type ScoreRow } from '../components/score-analytics/api';
import {
  DEFAULT_THRESHOLD, MIN_CORR_SAMPLE, confusion, evaluatorNames, LOW_SCORE_BELOW, pairPoints, parseThreshold, scoresOf,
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
  const matrix = useMemo(() => confusion(pairs, parseThreshold(u.t)), [pairs, u.t]);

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
            actions={<span className="dim" style={{ fontSize: 12 }}>分布 / 两评估器相关 / 混淆矩阵 · 全部由明细在前端计算</span>}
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
          <span className="dim" style={{ flexShrink: 0 }} title="时间窗跟随顶栏（顶栏是时间范围的唯一真源）">
            时间窗 {winLabel(win)}
          </span>
          <span className="dim" style={{ flexShrink: 0 }}>{visibleRows.length}/{rows.length} 条评分</span>
          {truncated && <Pill state="warn">已截断 {rows.length}/{total}</Pill>}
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
                <Empty main="当前时间窗没有评分" why={`窗口 ${winLabel(win)} 内 /api/v1/evaluations/scores 返回 0 条；换个时间窗或先跑一次评估器。`} />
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
              <Card
                title="分数分布"
                sub={`每个评估器 10 档（0–1，每档 0.1）· 低分率 = (score < ${LOW_SCORE_BELOW} 的条数)/n`
                  + (truncated ? ` · 窗口内共 ${total} 条，只分析了最新 ${rows.length} 条（接口上限 ${SCORE_LIMIT}）` : '')}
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
                sub={`${visibleRows.length} 条 · 点表头排序，点行打开链路 · 相关/矩阵用的是同一批明细的配对样本（n=${pairs.length}，至少 ${MIN_CORR_SAMPLE} 条才出系数；矩阵 n=${matrix.n}）`}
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
