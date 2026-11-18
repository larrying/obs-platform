// 实验详情：每个评估器的通过率 + 失败样本（消费 /experiments/{id}）
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { agentApi } from '../data/agentApi';
import { Card, Empty, Kpi, PageWrap, Pill, SkeletonRows, Table, TitleRow, pct } from '../ui';

interface TopFail { label: string; count: number }
interface ExpRow { trace_id?: string; service?: string; status?: string; scores?: Record<string, number> }
interface ExpResult {
  experiment: {
    id: string; name?: string; dataset?: string; dataset_id?: string; prompt_name?: string; prompt_version?: string;
    model?: string; status?: string; error?: string; rerun_of?: string; mode?: string;
    results?: { evaluators?: { name: string; count: number; passed: number; pass_rate: number; top_fail?: TopFail[] }[]; items?: number; rows?: ExpRow[] };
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

  const evals = d?.results?.evaluators ?? [];
  const rows = d?.results?.rows ?? [];
  const cmpRows = (evals ?? []).map(a => {
    const b = (cmp?.results?.evaluators ?? []).find(x => x.name === a.name);
    const av = Number(a.pass_rate) <= 1 ? Number(a.pass_rate) * 100 : Number(a.pass_rate);
    const bv = b ? (Number(b.pass_rate) <= 1 ? Number(b.pass_rate) * 100 : Number(b.pass_rate)) : null;
    return { name: a.name, a: av, b: bv, delta: bv == null ? null : bv - av };
  });
  const items = rows as unknown as Record<string, unknown>[];

  return (
    <PageWrap>
      <TitleRow
        crumb={<button className="btn btn-ghost" onClick={() => nav('/quality')}>质量 ›</button>}
        title={<span className="row" style={{ gap: 8 }}>{d?.name || '实验'}{d?.status && <Pill state={d.status === 'done' ? 'ok' : 'warn'}>{d.status}</Pill>}</span>}
      />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {loading && <Card title="实验"><SkeletonRows n={4} /></Card>}
        {!loading && !d && <Card title="实验"><Empty main="找不到这个实验" why="可能已被删除" /></Card>}
        {!loading && d && (
          <>
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label="数据集" value={d.dataset || '—'} actions={false} />
              <Kpi label="Prompt" value={d.prompt_name ? `${d.prompt_name} ${d.prompt_version ?? ''}` : '—'} actions={false} />
              <Kpi label="模型" value={d.model || '沿用线上'} actions={false} />
              <Kpi label="样本" value={String(d?.results?.items ?? rows.length ?? '—')} actions={false} />
            </div>
            <Card title="评估器通过率" sub={`${evals.length} 个评估器`} right={
              <span className="row" style={{ gap: 6 }}>
                <select className="btn" value={cmpId} onChange={e => setCmpId(e.target.value)}>
                  <option value="">对比另一个实验…</option>
                  {others.map(o => <option key={o.id} value={o.id}>{o.name || o.id}</option>)}
                </select>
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
            {items.length > 0 && (
              <>
                <div style={{ height: 10 }} />
                <Card title="逐条结果" sub={`${rows.length} 条 · 得分为各评估器均值`}>
                  <Table dense cols={[
                    { key: 'trace_id', label: '链路', render: r => <a className="mono" onClick={() => nav('/trace/' + String((r as unknown as ExpRow).trace_id) + '?type=llm')}>{String((r as unknown as ExpRow).trace_id ?? '').slice(0, 16)}</a> },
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
