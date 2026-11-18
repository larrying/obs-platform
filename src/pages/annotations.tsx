// 标注队列：LLM 评估的人工复核入口（真实后端：/api/v1/annotations）
// 样本来自「LLM 链路 → 加入标注队列」，复核结论（pass/fail）以 human 来源写回。
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, type AAnnotationItem } from '../data/agentApi';
import { errText } from '../hooks';
import { Card, Empty, ErrorState, Kpi, NextSteps, PageWrap, Pill, SkeletonRows, Table, TitleRow, nf, pct, toast, ts } from '../ui';

const QUEUE_LABEL: Record<string, string> = {
  q_refund: '退款回答复核', q_pii: 'PII 泄漏复核', q_toolerr: '工具失败归因',
};

export default function Annotations() {
  const nav = useNavigate();
  const [items, setItems] = useState<AAnnotationItem[]>([]);
  const [queues, setQueues] = useState<{ queue: string; pending: number; done: number; total: number }[]>([]);
  const [queue, setQueue] = useState('');
  const [status, setStatus] = useState<'pending' | 'all' | 'pass' | 'fail'>('pending');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState('');
  const [tick, setTick] = useState(0);

  const load = useCallback(() => {
    setLoading(true); setErr('');
    agentApi.annotations(queue, status === 'all' ? 'all' : status)
      .then(r => { setItems(r.items ?? []); setQueues(r.queues ?? []); })
      .catch(e => setErr(errText(e)))
      .finally(() => setLoading(false));
  }, [queue, status]);
  useEffect(load, [load, tick]);

  const decide = async (it: AAnnotationItem, decision: 'pass' | 'fail') => {
    setBusy(it.id);
    try {
      await agentApi.decideAnnotation(it.id, decision, note);
      toast(decision === 'pass' ? '已标记通过' : '已标记失败');
      setNote('');
      setTick(t => t + 1);
    } catch (e) { toast('提交失败：' + errText(e)); }
    finally { setBusy(''); }
  };

  const totalPending = queues.reduce((a, q) => a + q.pending, 0);
  const totalDone = queues.reduce((a, q) => a + q.done, 0);
  const totalAll = queues.reduce((a, q) => a + q.total, 0);
  const lowScore = items.filter(i => i.score > 0 && i.score < 0.7).length;

  return (
    <PageWrap>
      <TitleRow title="标注队列"
        actions={<span className="dim" style={{ fontSize: 12 }}>{nf(totalPending)} 个待复核 / 共 {nf(totalAll)}</span>} />
      <div className="queryrow">
        <select className="btn" style={{ height: 26 }} value={queue} onChange={e => setQueue(e.target.value)}>
          <option value="">全部队列</option>
          {queues.map(q => <option key={q.queue} value={q.queue}>{QUEUE_LABEL[q.queue] ?? q.queue}（{q.pending}）</option>)}
        </select>
        <div className="seg">
          {([['pending', '待复核'], ['pass', '已通过'], ['fail', '已判失败'], ['all', '全部']] as const).map(([k, l]) => (
            <button key={k} className={status === k ? 'on' : ''} onClick={() => setStatus(k)}>{l}</button>
          ))}
        </div>
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 11.5 }}>样本来自 LLM 链路；结论以 human 来源写回评分</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {err && <Card title="加载失败"><ErrorState msg={err} onRetry={() => setTick(t => t + 1)} /></Card>}

        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="队列" value={String(queues.length)} foot={`${nf(totalAll)} 个样本`} actions={false} />
          <Kpi label="待复核" value={nf(totalPending)} tone={totalPending ? 'warn' : 'neutral'}
            foot={totalAll ? `${pct((totalDone / Math.max(1, totalAll)) * 100, 0)} 已完成` : '还没有样本'} actions={false} />
          <Kpi label="当前筛选" value={nf(items.length)} foot={status === 'all' ? '全部状态' : status === 'pending' ? '待复核' : status === 'pass' ? '已通过' : '已判失败'} actions={false} />
          <Kpi label="低分样本" value={nf(lowScore)} tone={lowScore ? 'warn' : 'neutral'} foot="score < 0.7（当前列表）" actions={false} />
        </div>

        <Card title="样本" sub={`${items.length} 条 · 点一行查看链路，可直接判定`}>
          {loading ? <SkeletonRows n={6} /> : items.length === 0 ? (
            <Empty main={status === 'pending' ? '没有待复核样本' : '没有匹配的样本'}
              why="在「LLM 链路」里挑一条调用点「加入标注队列」，样本就会出现在这里"
              action={<button className="btn btn-primary" onClick={() => nav('/llm/traces')}>去 LLM 链路挑样本</button>} />
          ) : (
            <Table<AAnnotationItem> dense
              rowTone={r => (r.status === 'fail' ? 'bad' : r.status === 'pass' ? 'ok' : 'warn')}
              cols={[
                { key: 'trace_id', label: '链路', render: r => (
                  <a className="mono link" onClick={e => { e.stopPropagation(); nav('/trace/' + r.trace_id + '?type=llm'); }}>{r.trace_id.slice(-12)}</a>
                ) },
                { key: 'queue', label: '队列', render: r => <Pill state="plain">{QUEUE_LABEL[r.queue] ?? r.queue}</Pill> },
                { key: 'service', label: '服务', render: r => <span className="mono">{r.service || '—'}</span> },
                { key: 'score', label: '分数', right: true, render: r => (r.score > 0 ? r.score.toFixed(2) : '—') },
                { key: 'reason', label: '入队原因', render: r => <span className="dim clamp1" style={{ maxWidth: 320 }}>{r.reason || '—'}</span> },
                { key: 'status', label: '状态', render: r => <Pill state={r.status === 'pass' ? 'ok' : r.status === 'fail' ? 'bad' : 'warn'}>{r.status === 'pass' ? '通过' : r.status === 'fail' ? '失败' : '待复核'}</Pill> },
                { key: 'created_ms', label: '加入时间', render: r => <span className="mono dim">{ts(r.created_ms)}</span> },
                { key: 'act', label: '操作', render: r => (
                  <span className="row" style={{ gap: 6 }}>
                    <button className="btn btn-ghost" style={{ height: 22, fontSize: 11 }}
                      disabled={busy === r.id || r.status === 'pass'}
                      onClick={async e => { e.stopPropagation(); await decide(r, 'pass'); }}>通过</button>
                    <button className="btn btn-ghost" style={{ height: 22, fontSize: 11 }}
                      disabled={busy === r.id || r.status === 'fail'}
                      onClick={async e => { e.stopPropagation(); await decide(r, 'fail'); }}>判失败</button>
                  </span>
                ) },
              ]}
              rows={items} />
          )}
          <div className="row" style={{ gap: 8, marginTop: 8 }}>
            <input className="input" style={{ flex: 1, maxWidth: 420 }} value={note}
              onChange={e => setNote(e.target.value)} placeholder="复核备注（可选，随判定一起保存）" />
            <span className="dim" style={{ fontSize: 11.5 }}>判定会写入审计，并以 human 来源回写评分</span>
          </div>
        </Card>

        <NextSteps items={[
          ['去 LLM 链路挑样本', () => nav('/llm/traces')],
          ['看评分记录', () => nav('/quality?tab=scores')],
        ]} />
      </div>
    </PageWrap>
  );
}
