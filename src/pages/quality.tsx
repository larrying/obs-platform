import { useUrlState, useHashTab } from '../hooks';
import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AskAI } from '../components/AskAI';
import { agentApi, type AEvaluator, type AExperiment, type APrompt, type APromptVersion, type AScore } from '../data/agentApi';
import { Chart, ErrorState, TimeRange, usd, winMs, NextSteps, winToRange } from '../ui';
import { Card, Drawer, Empty, Field, Input, Kpi, Modal, PageWrap, Pill, Select, SkeletonRows, Table, TabRow, TitleRow, nf, pct, toast } from '../ui';


export default function Quality() {
  const nav = useNavigate();
  const [spQ] = useSearchParams();
  const systemParam = spQ.get('system') ?? '';
  const [winObj, setWinObj] = useUrlState({ win: '24h' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v });
  const [tab, setTab] = useHashTab('evals');
  const [evs, setEvs] = useState<AEvaluator[]>([]);
  const [scores, setScores] = useState<AScore[]>([]);
  const [scoresTotal, setScoresTotal] = useState(0);
  const [prompts, setPrompts] = useState<APrompt[]>([]);
  const [agentFilter, setAgentFilter] = useState('');
  const [appSel, setAppSel] = useState('');
  const [apps, setApps] = useState<string[]>([]);
  const [exps, setExps] = useState<AExperiment[]>([]);
  const [dlg, setDlg] = useState<'' | 'prompt' | 'dataset' | 'exp'>('');
  const [ef, setEf] = useState({ name: '', dataset: '', prompt: '', version: '', model: '' });
  const [diffA, setDiffA] = useState('');
  const [fail, setFail] = useState<AScore | null>(null);
  const [diffB, setDiffB] = useState('');
  const [pf, setPf] = useState({ name: '', version: 'v1', body: '' });
  const [df, setDf] = useState({ name: '', query: '' });
  const [formErr, setFormErr] = useState('');
  const [stats, setStats] = useState<{ evaluator: string; count: number; passed: number; avg_score: number }[]>([]);
  const [trend, setTrend] = useState<{ ts_ms: number; count: number; passed: number }[]>([]);
  const [judgeMode, setJudgeMode] = useState('');
  const [datasets, setDatasets] = useState<{ id: string; name?: string; size?: number; query?: string; from_ms?: number; to_ms?: number; created_ms?: number }[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');

  useEffect(() => {
    let alive = true; setLoading(true);
    Promise.all([agentApi.evaluators(win, systemParam || undefined), agentApi.scores(win, appSel, systemParam || undefined), agentApi.prompts(), agentApi.experiments(), agentApi.datasets()])
      .then(([e, s, p, x, ds]) => {
        if (!alive) return;
        const ev: { stats?: typeof stats; series?: typeof trend; judge?: { mode?: string } } = e as never;
        setEvs(e.evaluators ?? []); setScores(s.scores ?? []); setScoresTotal(s.total ?? (s.scores ?? []).length); setPrompts(p.prompts ?? []); setExps(x.experiments ?? []); setDatasets(ds.datasets ?? []);
        setStats(ev.stats ?? []); setTrend(ev.series ?? []); setJudgeMode(ev.judge?.mode ?? '');
      })
      .catch(e => { if (alive) setErr(String((e as Error).message ?? e).replace(/^\d{3}\s*/, '')); })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win, appSel, systemParam]);

  // 应用下拉的候选（来自 /applications，避免只列本页出现过的应用）
  useEffect(() => {
    let alive = true;
    agentApi.applications(win).then(r => { if (alive) setApps((r.applications ?? []).map(a => a.app).filter(Boolean)); }).catch(() => {});
    return () => { alive = false; };
  }, [win]);

  return (
    <PageWrap>
      <TitleRow title={tab === 'prompts' ? 'Prompt 管理' : tab === 'experiments' ? '实验' : '评估中心'} actions={<>
        <button className="btn" onClick={async () => {
          const name = prompt('评估器名称', 'quality')?.trim();
          if (!name) return;
          try { await agentApi.evalRun(name, win); toast('已提交评估任务'); setScores((await agentApi.scores(win)).scores ?? []); } catch (e) { toast('提交失败：' + String(e)); }
        }}>运行评估</button>
        <span className="dim" style={{ fontSize: 12, marginLeft: 8 }}>{nf(scoresTotal || scores.length)} 条评分{(scoresTotal || 0) > scores.length ? `（显示最近 ${scores.length} 条）` : ''}</span>
      </>} />
      <div className="queryrow"><TimeRange value={win} onChange={setWin} /></div>
      <TabRow tabs={[['evals', '评估器', evs.length], ['scores', '评分记录', scores.length], ['prompts', 'Prompt 版本', prompts.length], ['experiments', '实验', exps.length]]} value={tab} onChange={setTab} />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {tab === 'evals' && stats.length > 0 && (
          <div className="kpis" style={{ marginBottom: 10 }}>
            {stats.slice(0, 4).map(st => (
              <Kpi key={st.evaluator} label={st.evaluator}
                value={pct((st.count ? st.passed / st.count : 0) * 100, 1)}
                tone={(st.count ? st.passed / st.count : 0) >= 0.8 ? 'neutral' : 'warn'}
                foot={`${st.count} 条 · 均分 ${st.avg_score.toFixed(2)}${judgeMode ? ' · ' + judgeMode : ''}`} />
            ))}
          </div>
        )}
        {trend.length > 1 && (
          <div style={{ marginBottom: 10 }}>
            <Card title="通过率趋势" sub={`${win} · 每桶通过/总数`}>
              <Chart height={150} range={winToRange(win)} series={[{
                name: '通过率 %',
                points: trend.map(t => ({ ts: t.ts_ms, value: t.count ? (t.passed / t.count) * 100 : 0 })),
              }]} />
            </Card>
          </div>
        )}
        {tab === 'evals' && (
          <Card title="评估器" sub="这里列的就是 worker 真正会跑的（含阈值）；阈值同时用于 KPI 与行颜色"
            right={
              <button className="btn btn-ghost" onClick={async () => {
                try { await agentApi.evalRun('', win); toast('已提交评估'); setScores((await agentApi.scores(win)).scores ?? []); }
                catch (e) { toast('失败：' + String(e)); }
              }}>对当前窗口跑一次</button>
            }>
            {err ? <ErrorState msg={err} onRetry={() => setWin(win)} /> : loading ? <SkeletonRows n={6} /> : evs.length === 0 ? <Empty main="没有评估器" why="检查 worker 是否启用" /> : (
              <Table<AEvaluator>
                dense
                cols={[
                  { key: 'name', label: '评估器', render: r => <span className="mono">{r.name}</span> },
                  { key: 'kind', label: '类型', render: r => <Pill state="plain">{r.kind === 'llm' ? '模型 judge' : '规则'}</Pill> },
                  { key: 'description', label: '说明' },
                  { key: 'stats', label: '窗口内', render: r => {
                    const st = stats.find(x => x.evaluator === r.name);
                    if (!st) return <span className="dim">0 条</span>;
                    const rate = st.count ? (st.passed / st.count) * 100 : 0;
                    return <span>{nf(st.count)} 条 · 通过 {rate.toFixed(1)}%</span>;
                  } },
                  { key: 'threshold', label: '通过线', right: true, render: r => (
                    <input className="input" style={{ width: 64, height: 24, textAlign: 'right' }} defaultValue={r.threshold}
                      onBlur={async e => {
                        const v = Number(e.target.value);
                        if (!isFinite(v) || v <= 0 || v > 1) { toast('阈值需在 (0,1]'); return; }
                        try { const res = await agentApi.setEvaluatorConfig(r.name, r.enabled, v); setEvs(res.evaluators ?? evs); toast('已保存阈值'); }
                        catch (err) { toast('保存失败：' + String((err as Error).message)); }
                      }} />
                  ) },
                  { key: 'enabled', label: '状态', render: r => (
                    <button className={'btn btn-ghost'} style={{ height: 24 }}
                      onClick={async () => {
                        try { const res = await agentApi.setEvaluatorConfig(r.name, !r.enabled, r.threshold); setEvs(res.evaluators ?? evs); toast(r.enabled ? '已停用' : '已启用'); }
                        catch (err) { toast('保存失败：' + String((err as Error).message)); }
                      }}>
                      <Pill state={r.enabled ? 'ok' : 'nodata'}>{r.enabled ? '启用' : '停用'}</Pill>
                    </button>
                  ) },
                ]}
                rows={evs}
              />
            )}
          </Card>
        )}
        {tab === 'scores' && (
          <Card title="评分记录" sub="通过/不通过用该评估器当时的阈值判定（与 KPI 同口径）"
            right={<div className="row" style={{ gap: 8 }}>
              <span className="dim" style={{ fontSize: 11.5 }}>应用</span>
              <select className="btn" style={{ height: 26 }} value={appSel} onChange={e => setAppSel(e.target.value)}>
                <option value="">全部</option>
                {apps.map(a => <option key={a} value={a}>{a}</option>)}
              </select>
              <span className="dim" style={{ fontSize: 11.5 }}>Agent</span>
              <select className="btn" style={{ height: 26 }} value={agentFilter} onChange={e => setAgentFilter(e.target.value)}>
                <option value="">全部</option>
                {[...new Set(scores.map(x => x.agent).filter(Boolean))].map(a => <option key={a} value={a}>{a}</option>)}
              </select>
            </div>}>
            {loading ? <SkeletonRows n={6} /> : scores.length === 0 ? <Empty main="还没有评分" why="评估 worker 每 60s 跑一次，稍后再看" /> : (
              <Table<AScore>
                dense
                rowTone={r => (r.score < (r.threshold ?? 0.7) ? 'bad' : 'ok')}
                cols={[
                  { key: 'evaluator', label: '评估器' },
                  { key: 'label', label: '结论', render: r => <Pill state={r.score >= (r.threshold ?? 0.7) ? 'ok' : 'bad'}>{r.label}</Pill> },
                  { key: 'score', label: '得分', right: true, sortable: true, render: r => `${r.score.toFixed(2)} / ${(r.threshold ?? 0.7).toFixed(2)}` },
                  { key: 'service', label: '服务', render: r => <span className="mono">{r.service || '—'}</span> },
                  { key: 'agent', label: 'Agent', render: r => r.agent || '—' },
                  { key: 'model', label: '模型', render: r => r.model || '—' },
                  { key: 'prompt_version', label: 'Prompt', render: r => r.prompt_version || '—' },
                  { key: 'trace_id', label: '链路', render: r => <span className="mono">{r.trace_id.slice(0, 14)}</span> },
                ]}
                rows={agentFilter ? scores.filter(x => x.agent === agentFilter) : scores}
                onRow={r => setFail(r)}
              />
            )}
          </Card>
        )}
        {tab === 'experiments' && (<>
          <Card title="数据集" sub={`${datasets.length} 个 · 新建时按当前窗口快照`}>
            {datasets.length === 0 ? <Empty main="还没有数据集"
              why="数据集是回归测试的固定样本：按当前时间窗采样一次，之后改 Prompt 也能用同一批样本对比"
              action={<button className="btn btn-primary" onClick={() => { setFormErr(''); setDlg('dataset'); }}>+ 新建数据集</button>} /> : (
              <Table dense cols={[
                { key: 'id', label: 'ID', render: r => <span className="mono">{String(r.id).slice(0, 16)}</span> },
                { key: 'name', label: '名称', render: r => String(r.name ?? '—') },
                { key: 'size', label: '样本', right: true, render: r => (r.size != null ? String(r.size) : '—') },
                { key: 'query', label: '查询', render: r => String(r.query ?? '全部') },
                { key: 'window', label: '窗口', render: r => (Number(r.from_ms) ? `${new Date(Number(r.from_ms)).toLocaleTimeString('zh-CN', { hour12: false })}` : '—') },
              ]} rows={datasets as unknown as Record<string, unknown>[]} />
            )}
          </Card>
          <div style={{ height: 10 }} />
          <Card title="离线实验" sub="数据集 × 变体 × 指标对比" right={
            <span className="row" style={{ gap: 6 }}>
              <button className="btn btn-ghost" onClick={() => { setFormErr(''); setDlg('dataset'); }}>+ 新建数据集</button>
              <button className="btn btn-ghost" onClick={() => { setFormErr(''); setDlg('exp'); }}>+ 新建实验</button>
            </span>
          }>
            {loading ? <SkeletonRows n={4} /> : exps.length === 0 ? <Empty main="还没有实验"
              why="选一个数据集 × 两个 Prompt 版本，就能跑一次离线对比（改 Prompt 前后谁更好）"
              action={<button className="btn btn-primary" onClick={() => { setFormErr(''); setDlg('exp'); }}>+ 新建实验</button>} /> : (
              <Table<AExperiment> dense cols={[
                { key: 'id', label: '实验' },
                { key: 'name', label: '名称', render: r => r.name || '—' },
                { key: 'dataset', label: '数据集', render: r => r.dataset || '—' },
                { key: 'status', label: '状态', render: r => <Pill state="plain">{r.status || 'draft'}</Pill> },
              ]} rows={exps} onRow={r => nav('/experiments/' + r.id)} />
            )}
          </Card>
        </>)}
        {tab === 'prompts' && (() => {
          const allVersions = prompts.flatMap(p => p.versions ?? []);
          const keyOf = (v: APromptVersion) => `${v.name}@${v.version}`;
          const pick = (k: string) => allVersions.find(v => keyOf(v) === k);
          return (
            <Card title="Prompt 版本" sub="按名称聚合 · 版本正文可对比 · 附带真实使用量（调用/错误/成本）"
              right={<button className="lnk" onClick={() => { setFormErr(''); setDlg('prompt'); }}>+ 新建版本</button>}>
              {loading ? <SkeletonRows n={4} /> : allVersions.length === 0 ? <Empty main="还没有保存的 Prompt" why="可从一个链路详情里把输入模板另存为版本" /> : (
                <>
                  <div className="row" style={{ gap: 8, marginBottom: 8 }}>
                    <span className="dim" style={{ fontSize: 12 }}>版本对比</span>
                    <select className="btn" value={diffA} onChange={e => setDiffA(e.target.value)}>
                      <option value="">选 A</option>
                      {allVersions.map(v => <option key={'a' + keyOf(v)} value={keyOf(v)}>{v.name} {v.version}</option>)}
                    </select>
                    <select className="btn" value={diffB} onChange={e => setDiffB(e.target.value)}>
                      <option value="">选 B</option>
                      {allVersions.map(v => <option key={'b' + keyOf(v)} value={keyOf(v)}>{v.name} {v.version}</option>)}
                    </select>
                    <span className="spacer" />
                    <span className="dim" style={{ fontSize: 11 }}>未注册的 prompt 会标注「未注册」</span>
                  </div>
                  {diffA && diffB && (
                    <div className="grid2" style={{ marginBottom: 10 }}>
                      {[diffA, diffB].map((k, i) => {
                        const v = pick(k);
                        return (
                          <div key={k} style={{ border: '1px solid var(--line)', borderRadius: 4, padding: 8 }}>
                            <div className="dim" style={{ fontSize: 11, marginBottom: 4 }}>
                              {i === 0 ? 'A' : 'B'} · {k} {v?.model ? `· ${v.model}` : ''}
                            </div>
                            <pre className="mono" style={{ margin: 0, fontSize: 11, whiteSpace: 'pre-wrap', maxHeight: 220, overflow: 'auto' }}>
                              {v?.body || '(这个版本没有保存正文)'}
                            </pre>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <Table<APrompt> dense
                    cols={[
                      { key: 'name', label: '名称', render: r => <span className="mono">{r.name}</span> },
                      { key: 'versions', label: '版本', render: r => <span className="row" style={{ gap: 4 }}>{(r.versions ?? []).map(v => <Pill key={v.version} state="plain">{v.version}</Pill>)}</span> },
                      { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(Number(r.count ?? 0)) },
                      { key: 'errors', label: '错误', right: true, sortable: true, render: r => (r.errors ? <span style={{ color: 'var(--bad)' }}>{nf(r.errors)}</span> : '0') },
                      { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => `${usd(Number(r.cost_usd ?? 0))}` },
                      { key: 'unused', label: '状态', render: r => (r.unused ? <Pill state="warn">未注册</Pill> : <Pill state="ok">使用中</Pill>) },
                    ]}
                    rows={prompts} />
                </>
              )}
            </Card>
          );
        })()}
      </div>

      {fail && (
        <Drawer title={<span className="row" style={{ gap: 8 }}>评分 · {fail.evaluator}
          <AskAI label="问这条评分"
            prompt={`这条链路的「${fail.evaluator}」评估是 ${fail.label}（${fail.score?.toFixed(2) ?? '—'}），理由：${fail.reasoning ?? ''}。为什么没通过？怎么改？`}
            facts={{ chips: [`${fail.score?.toFixed(2) ?? '—'} 分`, fail.service ?? ''] }} />
        </span>} onClose={() => setFail(null)}>
          <div className="pad" style={{ paddingTop: 12 }}>
            <div className="row" style={{ gap: 8, marginBottom: 10 }}>
              <Pill state={fail.score >= 0.8 ? 'ok' : fail.score >= 0.5 ? 'warn' : 'bad'}>{fail.label}</Pill>
              <span className="mono" style={{ fontSize: 12 }}>trace {fail.trace_id.slice(0, 16)}</span>
              <span className="spacer" />
              <b>{fail.score.toFixed(2)}</b>
            </div>
            <dl className="kv" style={{ padding: 0 }}>
              <dt>评估器</dt><dd>{fail.evaluator}</dd>
              <dt>得分</dt><dd>{fail.score.toFixed(2)} / 1.00</dd>
              <dt>理由</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{fail.reasoning || '—'}</dd>
            </dl>
          </div>
        </Drawer>
      )}

      {dlg === 'exp' && (
        <Modal title="新建离线实验" onClose={() => setDlg('')} footer={<>
          <button className="btn" onClick={() => setDlg('')}>取消</button>
          <button className="btn btn-primary" onClick={async () => {
            if (!ef.dataset) { setFormErr('请选择数据集'); return; }
            try {
              const res = await fetch('/api/v1/experiments', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: ef.name || undefined, dataset_id: ef.dataset, prompt_name: ef.prompt || undefined, prompt_version: ef.version || undefined, model: ef.model || undefined }) });
              if (!res.ok) throw new Error(await res.text());
              toast('实验已创建');
              setExps((await agentApi.experiments()).experiments ?? []);
              setDlg('');
            } catch (e) { setFormErr(String(e)); }
          }}>创建</button>
        </>}>
          <Field label="实验名称" hint="可留空"><Input value={ef.name} onChange={v => setEf({ ...ef, name: v })} placeholder="回归 · v2 prompt" /></Field>
          <Field label="数据集">
            <Select value={ef.dataset} onChange={v => setEf({ ...ef, dataset: v })}
              options={[['', '请选择'], ...datasets.map(d => [d.id, `${d.name || d.id} (${d.size ?? 0} 样本)`] as [string, string])]} />
          </Field>
          <div className="grid2">
            <Field label="Prompt 名称"><Input value={ef.prompt} onChange={v => setEf({ ...ef, prompt: v })} placeholder="support-billing" /></Field>
            <Field label="Prompt 版本"><Input value={ef.version} onChange={v => setEf({ ...ef, version: v })} placeholder="v2" /></Field>
          </div>
          <Field label="模型" hint="可留空=沿用线上"><Input value={ef.model} onChange={v => setEf({ ...ef, model: v })} placeholder="gpt-4o" /></Field>
          {formErr && <div className="field-error">{formErr}</div>}
        </Modal>
      )}

      {dlg === 'prompt' && (
        <Modal title="新建 Prompt 版本" onClose={() => setDlg('')} footer={<>
          <button className="btn" onClick={() => setDlg('')}>取消</button>
          <button className="btn btn-primary" onClick={async () => {
            if (!pf.name.trim() || !pf.version.trim()) { setFormErr('名称与版本必填'); return; }
            try {
              await agentApi.createPrompt(pf.name.trim(), pf.version.trim(), pf.body);
              toast('已创建 ' + pf.name + ' ' + pf.version);
              setPrompts((await agentApi.prompts()).prompts ?? []);
              setDlg('');
            } catch (e) { setFormErr(String(e)); }
          }}>创建</button>
        </>}>
          <div className="grid2">
            <Field label="名称"><Input value={pf.name} onChange={v => setPf({ ...pf, name: v })} placeholder="support-billing" /></Field>
            <Field label="版本"><Input value={pf.version} onChange={v => setPf({ ...pf, version: v })} placeholder="v1" /></Field>
          </div>
          <Field label="模板内容" hint="支持 {{变量}}">
            <textarea className="input mono" value={pf.body} onChange={e => setPf({ ...pf, body: e.target.value })} placeholder="你是客服助手，请基于以下上下文回答：{{context}}" />
          </Field>
          {formErr && <div className="field-error">{formErr}</div>}
        </Modal>
      )}

      {dlg === 'dataset' && (
        <Modal title="新建数据集" onClose={() => setDlg('')} footer={<>
          <button className="btn" onClick={() => setDlg('')}>取消</button>
          <button className="btn btn-primary" onClick={async () => {
            if (!df.name.trim()) { setFormErr('名称必填'); return; }
            try {
              await agentApi.createDataset(df.name.trim(), { fromMs: Date.now() - winMs(win), toMs: Date.now(), limit: 50, query: df.query });
              toast('已按 ' + win + ' 窗口采样');
              setDatasets((await agentApi.datasets()).datasets ?? []);
              setDlg('');
            } catch (e) { setFormErr(String(e)); }
          }}>按 {win} 采样</button>
        </>}>
          <Field label="名称"><Input value={df.name} onChange={v => setDf({ ...df, name: v })} placeholder="support-golden" /></Field>
          <Field label="过滤查询" hint="可留空=全部"><Input value={df.query} onChange={v => setDf({ ...df, query: v })} placeholder="status:error" mono /></Field>
          <div className="dim" style={{ fontSize: 12 }}>将按当前时间窗（{win}）采样最多 50 条链路。</div>
          {formErr && <div className="field-error">{formErr}</div>}
        </Modal>
      )}
      <div style={{ padding: '0 16px 12px' }}>
        <NextSteps items={tab === 'evals' ? [
          ['看评分记录（含理由）', () => setTab('scores')],
          ['回 LLM 链路看调用', () => nav('/llm/traces')],
          ['按 Prompt 版本对比', () => setTab('prompts')],
        ] : [
          ['看评分记录', () => setTab('scores')],
          ['回 LLM 链路', () => nav('/llm/traces')],
        ]} />
      </div>
    </PageWrap>
  );
}
