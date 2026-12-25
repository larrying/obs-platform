// 实验详情：每个评估器的通过率 + 失败样本（消费 /experiments/{id}）
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { agentApi, type AExperimentCompareRun, type AExperimentSummary } from '../data/agentApi';
import { experimentStatusText, experimentStatusTone } from '../lib/experiments';
import { Card, type Col, Empty, Kpi, PageWrap, Pill, SkeletonRows, Table, TitleRow, nf, pct, usd } from '../ui';

// A4 实验对比表的行定义：每条指标一格，值来自 /experiments/compare 的 summary。
// lowerBetter 决定“上涨是坏事还是好事”：P95/成本/Token 越低越好。
const CMP_METRICS: { key: keyof AExperimentSummary; label: string; fmt: (v: number) => string; lowerBetter: boolean }[] = [
  { key: 'items', label: '条数', fmt: v => nf(v), lowerBetter: false },
  { key: 'pass_rate', label: '通过率', fmt: v => pct(v * 100, 1), lowerBetter: false },
  { key: 'avg_score', label: '均分', fmt: v => v.toFixed(2), lowerBetter: false },
  { key: 'p95_ms', label: 'P95', fmt: v => `${nf(v)} ms`, lowerBetter: true },
  { key: 'cost_usd', label: '成本', fmt: v => usd(v), lowerBetter: true },
  { key: 'tokens', label: 'Token', fmt: v => nf(v), lowerBetter: true },
];

interface TopFail { label: string; count: number }
interface ExpRow { item_id?: string; trace_id?: string; service?: string; status?: string; scores?: Record<string, number> }
interface SkippedItem { item_id?: string; input?: string; trace_id?: string; status?: string }
interface ExpResult {
  experiment: {
    id: string; name?: string; dataset?: string; dataset_id?: string; prompt_name?: string; prompt_version?: string;
    model?: string; status?: string; error?: string; rerun_of?: string; mode?: string;
    results?: {
      evaluators?: { name: string; count: number; passed: number; pass_rate: number; top_fail?: TopFail[] }[];
      items?: number; rows?: ExpRow[];
      /** 纯文本条目（无 source_trace_id）数：没参与评估，要先去数据集里「跑一次」 */
      pending_text_items?: number;
      skipped?: SkippedItem[]; note?: string;
    };
  };
}

export default function ExperimentPage() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const [d, setD] = useState<ExpResult['experiment'] | null>(null);
  const [loading, setLoading] = useState(true);
  const [cmpId, setCmpId] = useState('');
  const [others, setOthers] = useState<{ id: string; name?: string }[]>([]);
  const [cmp, setCmp] = useState<ExpResult['experiment'] | null>(null);
  // 多选对比（最多 3 个其他实验，含当前共 4 个）；数据来自 /experiments/compare
  const [cmpIds, setCmpIds] = useState<string[]>([]);
  const [cmpRuns, setCmpRuns] = useState<AExperimentCompareRun[]>([]);
  const [cmpNote, setCmpNote] = useState('');
  const [cmpErr, setCmpErr] = useState('');

  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.experiment(id).then(x => { if (alive) setD(x.experiment as unknown as ExpResult['experiment']); }).finally(() => alive && setLoading(false));
    fetch('/api/v1/experiments').then(r => r.json()).then(j => setOthers((j.experiments ?? []).filter((e: { id: string }) => e.id !== id))).catch(() => {});
    return () => { alive = false; };
  }, [id]);

  useEffect(() => {
    if (!cmpId) { setCmp(null); return; }
    agentApi.experiment(cmpId).then(x => setCmp(x.experiment as unknown as ExpResult['experiment'])).catch(() => setCmp(null));
  }, [cmpId]);

  const cmpKey = cmpIds.join(',');
  useEffect(() => {
    if (!id || !cmpKey) { setCmpRuns([]); setCmpNote(''); setCmpErr(''); return; }
    let alive = true;
    agentApi.experimentCompare([id, ...cmpKey.split(',')])
      .then(j => {
        if (!alive) return;
        setCmpRuns(j.runs ?? []);
        setCmpErr('');
        setCmpNote((j.missing ?? []).length ? `已不存在（已跳过）：${j.missing.join('、')}` : '');
      })
      .catch(e => { if (!alive) return; setCmpRuns([]); setCmpErr('对比加载失败：' + String(e)); });
    return () => { alive = false; };
  }, [id, cmpKey]);

  const evals = d?.results?.evaluators ?? [];
  const rows = d?.results?.rows ?? [];
  const pendingText = d?.results?.pending_text_items ?? 0;
  const skipped = d?.results?.skipped ?? [];
  const cmpRows = (evals ?? []).map(a => {
    const b = (cmp?.results?.evaluators ?? []).find(x => x.name === a.name);
    const av = Number(a.pass_rate) <= 1 ? Number(a.pass_rate) * 100 : Number(a.pass_rate);
    const bv = b ? (Number(b.pass_rate) <= 1 ? Number(b.pass_rate) * 100 : Number(b.pass_rate)) : null;
    return { name: a.name, a: av, b: bv, delta: bv == null ? null : bv - av };
  });
  const items = rows as unknown as Record<string, unknown>[];
  const cmpRunsCols: Col<Record<string, unknown>>[] = [
    { key: 'metric', label: '指标' },
    ...cmpRuns.map((r, i) => ({
      key: 'c' + i, label: r.name || r.id, right: true,
      render: (row: Record<string, unknown>) => {
        const m = CMP_METRICS.find(x => x.key === row.metricKey);
        return m ? m.fmt(Number(row['c' + i] ?? 0)) : '—';
      },
    })),
    {
      key: 'delta', label: 'Δ（末列 − 首列）', right: true,
      render: (row: Record<string, unknown>) => {
        const m = CMP_METRICS.find(x => x.key === row.metricKey);
        const first = Number(row.c0 ?? 0);
        const last = Number(row['c' + (cmpRuns.length - 1)] ?? 0);
        if (!m || first === 0) return <span className="dim">—</span>;
        const dv = ((last - first) / Math.abs(first)) * 100;
        const tone = dv === 0 ? 'var(--t3)' : (m.lowerBetter ? dv < 0 : dv > 0) ? 'var(--ok)' : 'var(--bad)';
        return <span style={{ color: tone }}>{dv > 0 ? '+' : ''}{dv.toFixed(1)}%</span>;
      },
    },
  ];
  // 行 = 指标，列 = 各实验（首列是当前实验，末列＝末个实验与第一个的相对差）
  const cmpMetricRows: Record<string, unknown>[] = CMP_METRICS.map(m => {
    const row: Record<string, unknown> = { metric: m.label, metricKey: m.key };
    cmpRuns.forEach((r, i) => { row['c' + i] = Number(r.summary?.[m.key] ?? 0); });
    return row;
  });

  return (
    <PageWrap>
      <TitleRow
        crumb={<button className="btn btn-ghost" onClick={() => nav('/quality?tab=experiments')}>数据集与实验 ›</button>}
        title={<span className="row" style={{ gap: 8 }}>{d?.name || '实验'}{d?.status && <Pill state={experimentStatusTone(d.status)}>{experimentStatusText(d.status)}</Pill>}</span>}
      />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {loading && <Card title="实验"><SkeletonRows n={4} /></Card>}
        {!loading && !d && <Card title="实验"><Empty main="找不到这个实验" why="可能已被删除" /></Card>}
        {!loading && d && (
          <>
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label="数据集" value={d.dataset || '—'} />
              <Kpi label="Prompt" value={d.prompt_name ? `${d.prompt_name} ${d.prompt_version ?? ''}` : '—'} />
              <Kpi label="模型" value={d.model || '沿用线上'} />
              <Kpi label="可评估条目" value={String(d?.results?.items ?? rows.length ?? '—')} />
              {pendingText > 0 && (
                <Kpi label="纯文本待跑" value={String(pendingText)} tone="warn"
                  foot="先在数据集里「跑一次」才有输出可评估" />
              )}
            </div>
            {pendingText > 0 && (
              // 跑了实验但一半条目没参与，不能在结果里默默消失
              <Card title="这次实验没评估全部条目" sub={`${pendingText} 条纯文本条目没有链路，已被标记为 skipped_no_trace`}>
                <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                  <span style={{ fontSize: 12.5 }}>
                    纯文本条目要先跑一次模型才有输出可评估：AI 可观测 › 数据集与实验 › 点数据集名称 › 条目「跑一次」，跑完重跑本实验即可计入。
                  </span>
                  <span className="spacer" />
                  <button className="btn btn-ghost" onClick={() => nav('/quality?tab=experiments')}>去数据集</button>
                </div>
                {skipped.length > 0 && (
                  <div className="dim" style={{ fontSize: 11.5, marginTop: 6 }}>
                    {skipped.slice(0, 5).map(s => `· ${s.status ?? 'skipped'} ${(s.input ?? '').slice(0, 40)}`).join('  ')}
                  </div>
                )}
              </Card>
            )}
            <div style={{ height: 10 }} />
            <Card title="评估器通过率" sub={`${evals.length} 个评估器`} right={
              <span className="row" style={{ gap: 6 }}>
                {others.length > 0 && (
                  <select className="btn" value={cmpId} onChange={e => setCmpId(e.target.value)} title="选择另一个实验逐评估器对比通过率">
                    <option value="">对比另一个实验…</option>
                    {others.map(o => <option key={o.id} value={o.id}>{o.name || o.id}</option>)}
                  </select>
                )}
                <button className="btn btn-ghost" onClick={async () => {
                  if (!d) return;
                  try {
                    const res = await fetch('/api/v1/experiments', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                      // dataset 是 JOIN 出来的“名称”，提交必须用 dataset_id（之前用名字导致必 failed）
                      body: JSON.stringify({ name: (d.name || 'exp') + ' · 重跑', dataset_id: d.dataset_id, prompt_name: d.prompt_name, prompt_version: d.prompt_version, model: d.model }) });
                    if (!res.ok) throw new Error(await res.text());
                    const j = await res.json();
                    nav('/experiments/' + (j.experiment?.id ?? j.id));
                  } catch (e) { alert('重跑失败：' + String(e)); }
                }}>重跑</button>
              </span>
            }>
              {evals.length === 0 ? <Empty main="还没有评估结果" why="实验跑完会在这里出现通过率与失败样本" /> : (
                <Table dense cols={[
                  { key: 'name', label: '评估器' },
                  { key: 'count', label: '样本', right: true },
                  { key: 'passed', label: '通过', right: true },
                  { key: 'pass_rate', label: '通过率', right: true, render: r => { const v = Number(r.pass_rate); const pctv = v <= 1 ? v * 100 : v; return <Pill state={pctv >= 80 ? 'ok' : pctv >= 50 ? 'warn' : 'bad'}>{pct(pctv, 1)}</Pill>; } },
                  { key: 'top_fail', label: '主要失败原因', render: r => {
                    const tf = (r.top_fail as TopFail[] | undefined) ?? [];
                    return tf.length ? tf.map(x => `${x.label}×${x.count}`).join('、') : '—';
                  } },
                ]} rows={evals as unknown as Record<string, unknown>[]} />
              )}
            </Card>
            {cmp && (
              <div style={{ marginTop: 10 }}>
                <Card title={`对比 · ${d?.name || ''} vs ${cmp.name || cmp.id}`} sub="通过率差值（B − A）">
                  <Table dense cols={[
                    { key: 'name', label: '评估器' },
                    { key: 'a', label: 'A 通过率', right: true, render: r => pct(Number(r.a) <= 1 ? Number(r.a) * 100 : Number(r.a), 1) },
                    { key: 'b', label: 'B 通过率', right: true, render: r => (r.b == null ? '—' : pct(Number(r.b), 1)) },
                    { key: 'delta', label: 'Δ', right: true, render: r => {
                      if (r.delta == null) return <span className="dim">—</span>;
                      const dv = Number(r.delta);
                      return <span style={{ color: dv > 0 ? 'var(--ok)' : dv < 0 ? 'var(--bad)' : 'var(--t3)' }}>{dv > 0 ? '+' : ''}{dv.toFixed(1)} pt</span>;
                    } },
                  ]} rows={cmpRows} />
                </Card>
              </div>
            )}
            <div style={{ marginTop: 10 }} />
            <Card title="与其他实验对比" sub="指标：条数 / 通过率（分数 ≥ 0.7）/ 均分 / P95 / 成本 / Token" right={
              others.length === 0 ? undefined : <select className="btn" multiple size={Math.min(6, Math.max(2, others.length))} value={cmpIds}
                title="多选：最多 3 个其他实验（含当前共 4 个）"
                onChange={e => setCmpIds(Array.from(e.target.selectedOptions, o => o.value).slice(0, 3))}>
                {others.map(o => (
                  <option key={o.id} value={o.id} disabled={cmpIds.length >= 3 && !cmpIds.includes(o.id)}>{o.name || o.id}</option>
                ))}
              </select>
            }>
              {cmpRuns.length > 0 && cmpRuns.every(r => (r.summary?.items ?? 0) === 0) ? (
                <Empty main="这些实验没有可评估条目" why="实验只评估「有链路」的条目（回放真实输出）；纯文本条目需要先在数据集里「跑一次」，或在新建数据集时按时间窗快照采样。" />
              ) : others.length === 0 ? <Empty main="没有可对比的实验" why="先跑第二个实验：可点上方「重跑」，或新建一个不同 Prompt 版本的实验" />
                : cmpIds.length === 0 ? <Empty main="选择其他实验后显示指标对比" why="右上角多选，最多 3 个其他实验" />
                  : cmpErr ? <Empty main="对比加载失败" why={cmpErr} />
                    : cmpRuns.length < 2 ? <SkeletonRows n={3} />
                    : <>
                      <Table dense cols={cmpRunsCols} rows={cmpMetricRows} />
                      {cmpNote && <div className="dim" style={{ fontSize: 11.5, marginTop: 6 }}>{cmpNote}</div>}
                    </>}
            </Card>
            {items.length > 0 && (
              <>
                <div style={{ height: 10 }} />
                <Card title="逐条结果" sub={`${rows.length} 条 · 得分为各评估器均值`}>
                  <Table dense cols={[
                    { key: 'trace_id', label: '链路', render: r => { const tid = String((r as unknown as ExpRow).trace_id ?? ''); return (
                      <a className="mono" href={`#/llm/traces/${encodeURIComponent(tid)}`} title={`${tid}（中键 / ⌘ 点击新标签打开）`} onClick={e => {
                        e.stopPropagation();
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                        e.preventDefault();
                        nav('/llm/traces/' + encodeURIComponent(tid));
                      }}>{tid.slice(-16)}</a>
                    ); } },
                    { key: 'service', label: '服务', render: r => String((r as unknown as ExpRow).service ?? '—') },
                    { key: 'status', label: '状态', render: r => <Pill state={(r as unknown as ExpRow).status === 'ok' ? 'ok' : 'bad'}>{String((r as unknown as ExpRow).status ?? '—')}</Pill> },
                    { key: 'avg', label: '平均得分', right: true, render: r => {
                      const sc = Object.values((r as unknown as ExpRow).scores ?? {});
                      return sc.length ? (sc.reduce((a, b) => a + Number(b), 0) / sc.length).toFixed(2) : '—';
                    } },
                  ]} rows={items} />
                </Card>
              </>
            )}
          </>
        )}
      </div>
    </PageWrap>
  );
}
