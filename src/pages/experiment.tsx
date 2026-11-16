// 实验详情：每个评估器的通过率 + 失败样本（消费 /experiments/{id}）
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { agentApi } from '../data/agentApi';
import { Card, Empty, Kpi, PageWrap, Pill, SkeletonRows, Table, TitleRow, pct } from '../ui';

interface ExpResult {
  experiment: {
    id: string; name?: string; dataset?: string; prompt_name?: string; prompt_version?: string;
    model?: string; status?: string;
    results?: { evaluators?: { name: string; count: number; passed: number; pass_rate: number; top_fail?: string }[]; items?: unknown[] };
  };
}

export default function ExperimentPage() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const [d, setD] = useState<ExpResult['experiment'] | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.experiment(id).then(x => { if (alive) setD(x.experiment as unknown as ExpResult['experiment']); }).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [id]);

  const evals = d?.results?.evaluators ?? [];
  const items = (d?.results?.items ?? []) as Record<string, unknown>[];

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
              <Kpi label="样本" value={String(items.length || '—')} actions={false} />
            </div>
            <Card title="评估器通过率" sub={`${evals.length} 个评估器`} right={
              <button className="btn btn-ghost" onClick={() => window.location.reload()}>重跑/刷新</button>
            }>
              {evals.length === 0 ? <Empty main="还没有评估结果" why="实验跑完会在这里出现通过率与失败样本" /> : (
                <Table dense cols={[
                  { key: 'name', label: '评估器' },
                  { key: 'count', label: '样本', right: true },
                  { key: 'passed', label: '通过', right: true },
                  { key: 'pass_rate', label: '通过率', right: true, render: r => { const v = Number(r.pass_rate); const pctv = v <= 1 ? v * 100 : v; return <Pill state={pctv >= 80 ? 'ok' : pctv >= 50 ? 'warn' : 'bad'}>{pct(pctv, 1)}</Pill>; } },
                  { key: 'top_fail', label: '主要失败原因' },
                ]} rows={evals as unknown as Record<string, unknown>[]} />
              )}
            </Card>
            {items.length > 0 && (
              <>
                <div style={{ height: 10 }} />
                <Card title="逐条结果" sub={`${items.length} 条`}>
                  <Table dense cols={[
                    { key: 'trace_id', label: '链路', render: r => <span className="mono">{String(r.trace_id ?? '').slice(0, 16)}</span> },
                    { key: 'score', label: '得分', right: true, render: r => (r.score != null ? Number(r.score).toFixed(2) : '—') },
                    { key: 'label', label: '结论' },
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
