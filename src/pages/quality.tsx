import { useEffect, useState } from 'react';
import { agentApi, type AEvaluator, type AExperiment, type APrompt, type AScore } from '../data/agentApi';
import { Card, Empty, PageWrap, Pill, SkeletonRows, Table, TabRow, TitleRow, nf, toast, ts } from '../ui';

const W: [string, string][] = [['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];

export default function Quality() {
  const [win, setWin] = useState('24h');
  const [tab, setTab] = useState('evals');
  const [evs, setEvs] = useState<AEvaluator[]>([]);
  const [scores, setScores] = useState<AScore[]>([]);
  const [prompts, setPrompts] = useState<APrompt[]>([]);
  const [exps, setExps] = useState<AExperiment[]>([]);
  const [datasets, setDatasets] = useState<{ id: string; name?: string; size?: number; query?: string; from_ms?: number; to_ms?: number; created_ms?: number }[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true; setLoading(true);
    Promise.all([agentApi.evaluators(win), agentApi.scores(win), agentApi.prompts(), agentApi.experiments(), agentApi.datasets()])
      .then(([e, s, p, x, ds]) => { if (!alive) return; setEvs(e.evaluators ?? []); setScores(s.scores ?? []); setPrompts(p.prompts ?? []); setExps(x.experiments ?? []); setDatasets(ds.datasets ?? []); })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win]);

  return (
    <PageWrap>
      <TitleRow title="质量" actions={<>
        <button className="btn" onClick={async () => {
          const name = prompt('评估器名称', 'quality')?.trim();
          if (!name) return;
          try { await agentApi.evalRun(name, win); toast('已提交评估任务'); setScores((await agentApi.scores(win)).scores ?? []); } catch (e) { toast('提交失败：' + String(e)); }
        }}>运行评估</button>
        <span className="dim" style={{ fontSize: 12, marginLeft: 8 }}>{nf(scores.length)} 条评分</span>
      </>} />
      <div className="queryrow"><div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div></div>
      <TabRow tabs={[['evals', '评估器', evs.length], ['scores', '评分记录', scores.length], ['prompts', 'Prompt 版本', prompts.length], ['experiments', '实验', exps.length]]} value={tab} onChange={setTab} />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {tab === 'evals' && (
          <Card title="评估器" sub="内置 + 自定义 LLM-as-judge" right={
            <button className="btn btn-ghost" onClick={async () => {
              const name = prompt('评估器名称', 'correctness')?.trim();
              if (!name) return;
              try { await agentApi.evalRun(name, win); toast('已提交'); setScores((await agentApi.scores(win)).scores ?? []); } catch (e) { toast('失败：' + String(e)); }
            }}>对当前窗口跑一次</button>
          }>
            {loading ? <SkeletonRows n={6} /> : evs.length === 0 ? <Empty main="没有评估器" why="在配置中启用评估器后这里会显示" /> : (
              <Table<AEvaluator>
                dense
                cols={[
                  { key: 'name', label: '评估器' },
                  { key: 'kind', label: '类型', render: r => <Pill state="plain">{r.kind}</Pill> },
                  { key: 'target', label: '对象' },
                  { key: 'description', label: '说明' },
                  { key: 'threshold', label: '阈值', right: true },
                  { key: 'enabled', label: '状态', render: r => <Pill state={r.enabled ? 'ok' : 'nodata'}>{r.enabled ? '启用' : '停用'}</Pill> },
                ]}
                rows={evs}
              />
            )}
          </Card>
        )}
        {tab === 'scores' && (
          <Card title="评分记录" sub="逐条链路的自动打分">
            {loading ? <SkeletonRows n={6} /> : scores.length === 0 ? <Empty main="还没有评分" why="评估 worker 每 60s 跑一次，稍后再看" /> : (
              <Table<AScore>
                dense
                rowTone={r => (r.score < 0.5 ? 'bad' : r.score < 0.8 ? 'warn' : 'ok')}
                cols={[
                  { key: 'evaluator', label: '评估器' },
                  { key: 'label', label: '结论', render: r => <Pill state={r.score >= 0.8 ? 'ok' : r.score >= 0.5 ? 'warn' : 'bad'}>{r.label}</Pill> },
                  { key: 'score', label: '得分', right: true, sortable: true, render: r => r.score.toFixed(2) },
                  { key: 'trace_id', label: '链路', render: r => <span className="mono">{r.trace_id.slice(0, 16)}</span> },
                  { key: 'reasoning', label: '理由' },
                ]}
                rows={scores}
              />
            )}
          </Card>
        )}
        {tab === 'experiments' && (<>
          <Card title="数据集" sub={`${datasets.length} 个 · 新建时按当前窗口快照`}>
            {datasets.length === 0 ? <Empty main="还没有数据集" why="点右上「+ 新建数据集」按当前窗口采样一份" /> : (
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
            <button className="btn btn-ghost" onClick={async () => {
              const name = prompt('数据集名称', 'support-golden')?.trim();
              if (!name) return;
              const winMs = ({ '6h': 6, '24h': 24, '168h': 168 } as Record<string, number>)[win] * 3600000;
              try {
                await agentApi.createDataset(name, { fromMs: Date.now() - winMs, toMs: Date.now(), limit: 50 });
                toast('已按当前窗口采样'); setDatasets((await agentApi.datasets()).datasets ?? []);
              } catch (e) { toast('失败：' + String(e)); }
            }}>+ 新建数据集</button>
          }>
            {loading ? <SkeletonRows n={4} /> : exps.length === 0 ? <Empty main="还没有实验" why="选一个数据集与两个 Prompt 版本即可跑一次对比" /> : (
              <Table<AExperiment> dense cols={[
                { key: 'id', label: '实验' },
                { key: 'name', label: '名称', render: r => r.name || '—' },
                { key: 'dataset', label: '数据集', render: r => r.dataset || '—' },
                { key: 'status', label: '状态', render: r => <Pill state="plain">{r.status || 'draft'}</Pill> },
              ]} rows={exps} />
            )}
          </Card>
        </>)}
        {tab === 'prompts' && (
          <Card title="Prompt 版本" sub="版本与 diff 由控制面管理" right={
            <button className="btn btn-ghost" onClick={async () => {
              const name = prompt('Prompt 名称', 'support-billing')?.trim();
              if (!name) return;
              const version = prompt('版本号', 'v1')?.trim() || 'v1';
              const body = prompt('模板内容', '你是客服助手，请基于以下上下文回答：{{context}}') ?? '';
              try { await agentApi.createPrompt(name, version, body); toast('已创建'); window.location.reload(); } catch (e) { toast('失败：' + String(e)); }
            }}>+ 新建版本</button>
          }>
            {loading ? <SkeletonRows n={4} /> : prompts.length === 0 ? <Empty main="还没有保存的 Prompt" why="可从一个链路详情里把输入模板另存为版本" /> : (
              <Table<APrompt> dense cols={[{ key: 'name', label: '名称' }, { key: 'version', label: '版本' }, { key: 'updated_ms', label: '更新时间', render: r => (r.updated_ms ? ts(r.updated_ms) : '—') }]} rows={prompts} />
            )}
          </Card>
        )}
      </div>
    </PageWrap>
  );
}
