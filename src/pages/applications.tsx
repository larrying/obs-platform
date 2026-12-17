// LLM 应用清单（Datadog 的 ml_app 维度）：只回答“有哪些应用、各自量级与质量”，
// 排障/成本/评估各自回对应页面（与 Datadog 的分法一致）。
import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { agentApi, type AApplication } from '../data/agentApi';
import { namespaceName, useNamespaces } from '../data/namespaces';
import { errText, useUrlState, useGlobalWin } from '../hooks';
import { Card, Empty, ErrorState, Kpi, NextSteps, PageWrap, Pill, SkeletonRows, Table, TimeRange, TitleRow, ms, nf, pct, usd } from '../ui';

export default function Applications() {
  useNamespaces(); // 订阅命名空间注册表：加载完成后把 id 渲染成中文名
  const nav = useNavigate();
  const [sp] = useSearchParams();
  const sysParam = sp.get('namespace') ?? '';
  const [gwin] = useGlobalWin('6h');
  const [u, setU] = useUrlState({ win: gwin, service: '' });
  const win = u.win;
  const [rows, setRows] = useState<AApplication[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr('');
    agentApi.applications(win, sysParam || undefined)
      // 这是「LLM 应用」清单：没有模型、也没有 token 的应用只是普通服务（app 回落成服务名），
      // 放在这里会让人以为「标准服务也是 LLM 应用」。标准服务在 APM › 服务里看。
      .then(r => {
        if (!alive) return;
        const onlyLlm = (r.applications ?? []).filter(a => (a.models?.length ?? 0) > 0 || (a.tokens ?? 0) > 0);
        setRows(onlyLlm);
      })
      .catch(e => alive && setErr(errText(e)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win, tick, sysParam]);

  const shown = u.service ? rows.filter(r => (r.services ?? []).includes(u.service)) : rows;
  const reqs = shown.reduce((a, r) => a + r.requests, 0);
  const tokens = shown.reduce((a, r) => a + r.tokens, 0);
  const cost = shown.reduce((a, r) => a + r.cost_usd, 0);
  const withEvals = shown.filter(r => r.evals > 0);
  const passRate = withEvals.length
    ? withEvals.reduce((a, r) => a + r.eval_passed, 0) / Math.max(1, withEvals.reduce((a, r) => a + r.evals, 0)) * 100
    : null;

  return (
    <PageWrap>
      <TitleRow title="LLM 应用"
        actions={<span className="dim" style={{ fontSize: 12 }}>{shown.length} 个应用{u.service ? ` · 服务 ${u.service}` : ''}</span>} />
      <div className="queryrow">
        <TimeRange value={win} onChange={v => setU({ win: v })} />
        {u.service && (
          <>
            <Pill state="plain">服务：{u.service}</Pill>
            <button className="lnk" onClick={() => setU({ service: '' })}>清除</button>
          </>
        )}
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {err && <Card title="加载失败"><ErrorState msg={err} onRetry={() => setTick(t => t + 1)} /></Card>}
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="应用数" value={String(shown.length)} foot={`${win} 窗口`} />
          <Kpi label="调用" value={nf(reqs)} foot="按请求（链路）统计" />
          <Kpi label="Token" value={nf(tokens)} foot="输入 + 输出" />
          <Kpi label="成本" value={usd(cost)} foot="按模型价目估算" />
          <Kpi label="评估通过率" value={passRate == null ? '—' : pct(passRate)} foot={passRate == null ? '窗口内无评分' : '窗口内全部评分'} />
        </div>

        <Card title="应用清单" sub={`${win} · 按请求聚合 · 最多 200 个`}>
          {loading ? <SkeletonRows n={6} /> : shown.length === 0 ? (
            <Empty main={u.service ? '该服务没有上报 LLM 应用' : '当前窗口没有 LLM 应用'}
              why={u.service ? '这个服务只产生了普通链路（没有 gen_ai / ml_app 属性）' : '接入 OTel gen_ai 或设置 ml_app 属性后会自动出现'}
              action={<div className="row" style={{ gap: 8, justifyContent: 'center' }}>
                {u.service && <button className="btn" onClick={() => setU({ service: '' })}>看全部应用</button>}
                <button className="lnk" onClick={() => nav('/datasources')}>看接入指引<span className="nx-ar">→</span></button>
              </div>} />
          ) : (
            <Table<AApplication> dense
              rowTone={r => (r.error_rate > 10 ? 'bad' : r.error_rate > 3 ? 'warn' : 'ok')}
              // LLM 链路 = 统一链路页 + filter（app: 就是 ml_app，chips 里能显示、能改）
              onRow={r => nav('/traces?panel=table&filter=' + encodeURIComponent(`kind:llm app:${r.app}`))}
              cols={[
                { key: 'namespace', label: '命名空间', render: r => <span className="dim">{namespaceName(r.namespace)}</span> },
                { key: 'app', label: '应用', render: r => <b className="mono">{r.app}</b> },
                { key: 'services', label: '所属服务', render: r => <span className="dim">{(r.services ?? []).slice(0, 2).join(', ') || '—'}</span> },
                { key: 'requests', label: '调用', right: true, sortable: true, render: r => nf(r.requests) },
                { key: 'error_rate', label: '错误率', right: true, sortable: true, render: r => pct(r.error_rate, 2) },
                { key: 'p95', label: 'p95', right: true, sortable: true, render: r => ms(r.p95) },
                { key: 'tokens', label: 'Token', right: true, sortable: true, render: r => nf(r.tokens) },
                { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => usd(r.cost_usd) },
                { key: 'eval_pass_rate', label: '评估通过率', right: true, render: r => (r.evals > 0
                  ? <Pill state={r.eval_pass_rate >= 90 ? 'ok' : r.eval_pass_rate >= 70 ? 'warn' : 'bad'}>{pct(r.eval_pass_rate, 0)}</Pill>
                  : <span className="dim">未评估</span>) },
                { key: 'models', label: '模型', render: r => <span className="dim">{(r.models ?? []).slice(0, 2).join(', ') || '—'}</span> },
                { key: 'act', label: '查看', render: r => (
                  <span className="row" style={{ gap: 6 }}>
                    <button className="linkbtn" style={{ height: 22, fontSize: 11 }} onClick={e => { e.stopPropagation(); nav('/traces?panel=table&filter=' + encodeURIComponent(`kind:llm app:${r.app}`)); }}>链路</button>
                    <button className="linkbtn" style={{ height: 22, fontSize: 11 }} onClick={e => { e.stopPropagation(); nav('/cost'); }}>成本</button>
                    <button className="linkbtn" style={{ height: 22, fontSize: 11 }} onClick={e => { e.stopPropagation(); nav('/quality?tab=scores'); }}>评估</button>
                  </span>
                ) },
              ]}
              rows={shown} />
          )}
        </Card>
        <NextSteps items={[
          ['看全部 LLM 链路', () => nav('/llm/traces')],
          ['看成本构成', () => nav('/cost')],
          ['看评估通过率', () => nav('/quality?tab=evals')],
        ]} />
      </div>
    </PageWrap>
  );
}
