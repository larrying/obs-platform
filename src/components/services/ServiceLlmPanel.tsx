// 服务详情 · LLM：同一个服务在 AI 侧的样子（模型 / 工具 / Prompt / Token 效率）。
// 全部来自 /analytics 与 /applications（都带 service 作用域），不读全局 prompt 表：
// 全局 prompt 使用量和服务页的正确问题是「这个服务用了哪些 prompt」，不是「全平台有哪些」。
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { errText } from '../../hooks';
import { agentApi, type AApplication, type Row } from '../../data/agentApi';
import { Card, Empty, ErrorState, Kpi, nf, pct, p95Text, SkeletonRows, Table, usd } from '../../ui';

export function ServiceLlmPanel({ name, win }: { name: string; win: string }) {
  const nav = useNavigate();
  const [models, setModels] = useState<Row[]>([]);
  const [tools, setTools] = useState<Row[]>([]);
  const [prompts, setPrompts] = useState<Row[]>([]);
  const [apps, setApps] = useState<AApplication[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all([
      agentApi.analytics(win, 'model', `service:${name}`),
      agentApi.analytics(win, 'tool', `service:${name}`),
      agentApi.analytics(win, 'prompt', `service:${name}`),
      agentApi.applications(win),
    ]).then(([m, t, p, a]) => {
      if (!alive) return;
      setModels((m.rows ?? []) as Row[]);
      setTools((t.rows ?? []) as Row[]);
      setPrompts((p.rows ?? []) as Row[]);
      setApps((a.applications ?? []).filter(x => (x.services ?? []).includes(name)));
      setError('');
    }).catch(e => { if (alive) setError(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [win, name, retry]);

  if (error) return <ErrorState msg={error} onRetry={() => setRetry(r => r + 1)} hint="LLM 维度取自 /analytics 与 /applications" />;
  if (loading) return <SkeletonRows n={6} />;

  const calls = models.reduce((a, r) => a + r.count, 0);
  if (calls === 0) {
    return (
      <Empty
        main="这个服务没有模型调用"
        why={`${name} 在 ${win} 内没有带 gen_ai 属性的 span：它可能只是普通 APM 服务，或者模型调用由下游服务发出。`}
        action={<div className="row" style={{ gap: 8 }}>
          <button className="btn btn-primary" onClick={() => nav('/llm/traces?query=' + encodeURIComponent(`service:${name}`))}>去 LLM 链路</button>
          <button className="btn" onClick={() => nav('/llm/onboarding')}>看接入指南</button>
        </div>}
      />
    );
  }

  const tokens = models.reduce((a, r) => a + (r.tokens ?? 0), 0);
  const cost = models.reduce((a, r) => a + (r.cost_usd ?? 0), 0);

  return (
    <>
      <div className="kpis" style={{ marginBottom: 10 }}>
        <Kpi label="模型调用" value={nf(calls)} foot={`${models.length} 个模型 · ${win}`} />
        <Kpi label="平均 Token/调用" value={nf(tokens / Math.max(1, calls))} foot={`${nf(tokens)} Token 合计`} />
        <Kpi label="平均成本/调用" value={usd(cost / Math.max(1, calls))} foot={`${usd(cost)} 合计`} />
        <Kpi label="工具调用" value={nf(tools.reduce((a, r) => a + r.count, 0))} foot={`${tools.length} 个工具`} />
      </div>

      <div className="grid2">
        <Card title="模型分布" sub="按调用数与成本（带 model 的 span）">
          <Table<Row> dense rows={models} cols={[
            { key: 'key', label: '模型', render: r => <span className="mono">{r.key}</span> },
            { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(r.count) },
            { key: 'errors', label: '错误率', right: true, sortable: true, render: r => pct(r.count ? (r.errors / r.count) * 100 : 0, 2) },
            { key: 'p95', label: 'P95', right: true, sortable: true, render: r => p95Text(r.p95, win) },
            { key: 'tokens', label: 'Token', right: true, sortable: true, render: r => nf(r.tokens ?? 0) },
            { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => usd(r.cost_usd ?? 0) },
          ]} />
        </Card>
        <Card title="工具调用" sub="失败率最高的工具先修">
          {tools.length === 0 ? (
            <Empty main="没有工具调用" why="该服务窗口内没有 tool span" />
          ) : (
            <Table<Row> dense rows={tools} cols={[
              { key: 'key', label: '工具', render: r => <span className="mono">{r.key}</span> },
              { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(r.count) },
              { key: 'errors', label: '失败率', right: true, sortable: true, render: r => pct(r.count ? (r.errors / r.count) * 100 : 0, 2) },
              { key: 'p95', label: 'P95', right: true, sortable: true, render: r => p95Text(r.p95, win) },
            ]} />
          )}
        </Card>
      </div>

      <div style={{ height: 10 }} />

      <div className="grid2">
        <Card title="Prompt（按使用量）" sub="这个服务的 span 上带的 gen_ai.prompt.name"
          right={<button className="lnk" onClick={() => nav('/quality?tab=prompts')}>Prompt 管理<span className="nx-ar">→</span></button>}>
          {prompts.length === 0 ? (
            <Empty main="没有 Prompt 归属" why="span 上未带 gen_ai.prompt.name，模型调用无法归到具体 prompt"
              action={<button className="btn" onClick={() => nav('/llm/onboarding')}>看接入指南</button>} />
          ) : (
            <Table<Row> dense rows={prompts} cols={[
              { key: 'key', label: 'Prompt', render: r => <span className="mono">{r.key}</span> },
              { key: 'count', label: '使用', right: true, sortable: true, render: r => nf(r.count) },
              { key: 'errors', label: '错误率', right: true, sortable: true, render: r => pct(r.count ? (r.errors / r.count) * 100 : 0, 2) },
              { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => usd(r.cost_usd ?? 0) },
            ]} />
          )}
        </Card>
        <Card title="该服务的 LLM 应用" sub={`${apps.length} 个 ml_app · 点进应用清单`}
          right={<button className="lnk" onClick={() => nav('/llm/apps?service=' + encodeURIComponent(name))}>全部应用<span className="nx-ar">→</span></button>}>
          {apps.length === 0 ? (
            <Empty main="没有对应的 LLM 应用" why="该服务的链路没有 ml_app 维度"
              action={<button className="btn" onClick={() => nav('/llm/apps')}>打开 LLM 应用清单</button>} />
          ) : (
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              {apps.map(a => (
                <button key={a.app} className="chip" onClick={() => nav('/llm/traces?query=' + encodeURIComponent(`ml_app:${a.app}`))}>
                  <b className="mono">{a.app}</b>
                  <span className="dim">{nf(a.requests)} 次 · {nf(a.tokens)} Token</span>
                </button>
              ))}
            </div>
          )}
        </Card>
      </div>

      <div className="row" style={{ gap: 8, marginTop: 10 }}>
        <button className="btn" onClick={() => nav('/llm/traces?query=' + encodeURIComponent(`service:${name}`))}>看该服务的 LLM 链路<span className="nx-ar">→</span></button>
        <button className="btn" onClick={() => nav('/quality?tab=scores')}>看评估通过率<span className="nx-ar">→</span></button>
      </div>
    </>
  );
}
