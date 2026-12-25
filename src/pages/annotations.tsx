// 标注队列：LLM 评估的人工复核入口（真实后端：/api/v1/annotations）
// 样本来自「LLM 链路 → 加入标注队列」，复核结论（pass/fail）以 human 来源写回。
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, type AAnnotationItem, type AAnnotationProgress } from '../data/agentApi';
import { errText } from '../hooks';
import { Card, Empty, ErrorState, Kpi, NextSteps, PageWrap, Pill, SkeletonRows, Table, TitleRow, nf, pct, toast, ts } from '../ui';

const QUEUE_LABEL: Record<string, string> = {
  default: '默认队列', q_refund: '退款回答复核', q_pii: 'PII 泄漏复核', q_toolerr: '工具失败归因',
};

export default function Annotations() {
  const nav = useNavigate();
  const [items, setItems] = useState<AAnnotationItem[]>([]);
  const [queues, setQueues] = useState<{ queue: string; pending: number; done: number; total: number }[]>([]);
  // 进度由后端 GET /annotations 的 progress 字段直接给（total = pending + pass + fail），前端不再二次汇总
  const [progress, setProgress] = useState<AAnnotationProgress | null>(null);
  const [queue, setQueue] = useState('');
  const [status, setStatus] = useState<'pending' | 'all' | 'pass' | 'fail'>('pending');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState('');
  const [tick, setTick] = useState(0);
  // 指派：点单元格就地输入（Enter/失焦保存，Esc 取消），不用弹窗
  const [assignId, setAssignId] = useState('');
  const [assignDraft, setAssignDraft] = useState('');
  const assignCancel = useRef(false);

  const load = useCallback(() => {
    setLoading(true); setErr('');
    agentApi.annotations(queue, status === 'all' ? 'all' : status)
      .then(r => { setItems(r.items ?? []); setQueues(r.queues ?? []); setProgress(r.progress ?? null); })
      .catch(e => setErr(errText(e)))
      .finally(() => setLoading(false));
  }, [queue, status]);
  useEffect(load, [load, tick]);

  const decide = async (it: AAnnotationItem, decision: 'pass' | 'fail') => {
    setBusy(it.id);
    try {
      const r = await agentApi.decideAnnotation(it.id, decision, note);
      // 判定成功会把结论写回 eval_scores（source=human）：写回失败要单独说，不能只报“已标记”
      toast(r.score_warn ? (decision === 'pass' ? '已标记通过' : '已标记失败') + '：' + r.score_warn
        : (decision === 'pass' ? '已标记通过' : '已标记失败') + ' · 已写回评分');
      setNote('');
      setTick(t => t + 1);
    } catch (e) { toast('提交失败：' + errText(e)); }
    finally { setBusy(''); }
  };

  // 「下一条」：GET /annotations?next=1 领取并锁定一条（5 分钟租约），直接展现在表格首行。
  // 拿到的可能是别的队列的样本，所以插进列表而不是只刷当前筛选。
  const nextOne = async () => {
    setBusy('next');
    try {
      const r = await agentApi.annotationNext(queue);
      if (!r.item) { toast('队列里暂时没有可领取的样本'); return; }
      const it = r.item;
      setItems(prev => [it, ...prev.filter(x => x.id !== it.id)]);
      toast('已领取 ' + it.trace_id.slice(-12) + '（5 分钟内其他人拿不到这条）');
    } catch (e) { toast('领取失败：' + errText(e)); }
    finally { setBusy(''); }
  };

  // 锁标记：locked_until_ms 为空 = 没人持有（后端已把过期锁当作未锁）。
  const lockLeftMin = (it: AAnnotationItem) => Math.max(0, Math.ceil(((it.locked_until_ms ?? 0) - Date.now()) / 60000));

  // 指派复核人（POST /api/v1/annotations {id, assignee}）；空字符串 = 取消指派
  const saveAssignee = async (it: AAnnotationItem) => {
    setAssignId('');
    if (assignCancel.current) { assignCancel.current = false; return; }
    const name = assignDraft.trim();
    if (name === (it.assignee ?? '')) return;
    setBusy(it.id);
    try {
      await agentApi.assignAnnotation(it.id, name);
      setItems(prev => prev.map(x => (x.id === it.id ? { ...x, assignee: name } : x)));
      toast(name ? `已指派给 ${name}` : '已取消指派');
      setTick(t => t + 1);
    } catch (e) { toast('指派失败：' + errText(e)); }
    finally { setBusy(''); }
  };

  const totalPending = queues.reduce((a, q) => a + q.pending, 0);
  const totalDone = queues.reduce((a, q) => a + q.done, 0);
  const totalAll = queues.reduce((a, q) => a + q.total, 0);
  const lowScore = items.filter(i => i.score > 0 && i.score < 0.7).length;
  // 进度条数据：优先用后端 progress；后端还没上该字段时退回 queues 汇总（只能分出“已完成/待复核”）
  const progTotal = progress?.total ?? totalAll;
  const progPending = progress?.pending ?? totalPending;
  const progDone = progress ? progress.pass + progress.fail : totalDone;
  const progSegments = progress
    ? [{ label: '通过', n: progress.pass, color: 'var(--ok)' },
       { label: '失败', n: progress.fail, color: 'var(--bad)' },
       { label: '待复核', n: progress.pending, color: 'var(--warn)' }]
    : [{ label: '已完成', n: Math.max(0, progTotal - progPending), color: 'var(--ok)' },
       { label: '待复核', n: progPending, color: 'var(--warn)' }];

  return (
    <PageWrap>
      <TitleRow title="标注队列"
        actions={<span className="dim" style={{ fontSize: 12 }}>{nf(totalPending)} 个待复核 / 共 {nf(totalAll)}</span>} />
      <div className="queryrow">
        <select className="btn" style={{ height: 26 }} value={queue} onChange={e => setQueue(e.target.value)} aria-label="按队列筛选" title="按队列筛选">
          <option value="">全部队列</option>
          {queues.map(q => <option key={q.queue} value={q.queue}>{QUEUE_LABEL[q.queue] ?? q.queue}（{q.pending}）</option>)}
        </select>
        <div className="seg" role="group" aria-label="按状态筛选">
          {([['pending', '待复核'], ['pass', '已通过'], ['fail', '已判失败'], ['all', '全部']] as const).map(([k, l]) => (
            <button key={k} type="button" className={status === k ? 'on' : ''} aria-pressed={status === k} onClick={() => setStatus(k)}>{l}</button>
          ))}
        </div>
        <span className="spacer" />
        <button className="btn" disabled={busy === 'next'} title="按先进先出领取一条并锁定 5 分钟；别人正在复核的会跳过"
          onClick={() => void nextOne()}>{busy === 'next' ? '领取中…' : '下一条'}</button>
        <span className="dim" style={{ fontSize: 11.5 }}>样本来自 LLM 链路，复核结论记为人工评分</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {err && <Card title="加载失败"><ErrorState msg={err} onRetry={() => setTick(t => t + 1)} /></Card>}

        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="队列" value={String(queues.length)} foot={`${nf(totalAll)} 个样本`} />
          <Kpi label="待复核" value={nf(progPending)} tone={progPending ? 'warn' : 'neutral'}
            foot={progTotal ? `共 ${nf(progTotal)} 个样本` : '还没有样本'} />
          <Kpi label="已完成" value={nf(progDone)}
            foot={`通过 ${progress?.pass ?? 0} · 失败 ${progress?.fail ?? 0}`} />
          <Kpi label="低分样本" value={nf(lowScore)} tone={lowScore ? 'warn' : 'neutral'} foot="score < 0.7" />
        </div>

        {/* A7：复核进度条（通过/失败/待复核三段），比例分母是队列总样本数 */}
        <Card title="复核进度" sub={progress
          ? `共 ${nf(progTotal)} 个样本 · 通过 ${nf(progress.pass)} · 失败 ${nf(progress.fail)} · 待复核 ${nf(progress.pending)}`
          : `共 ${nf(progTotal)} 个样本 · 待复核 ${nf(progPending)}`}>
          {progTotal === 0 ? <div className="dim" style={{ fontSize: 12 }}>添加待复核样本后，这里会显示通过 / 失败 / 待复核的比例。</div> : (<>
            <div style={{ display: 'flex', height: 10, borderRadius: 5, overflow: 'hidden', background: 'var(--surface-3)' }}
              role="img" aria-label={progSegments.map(s => `${s.label} ${s.n}`).join('，')}
              title={progSegments.map(s => `${s.label} ${nf(s.n)}`).join(' · ')}>
              {progSegments.filter(s => s.n > 0).map(s => (
                <i key={s.label} style={{ width: `${(s.n / Math.max(1, progTotal)) * 100}%`, background: s.color }} />
              ))}
            </div>
            <div className="row" style={{ gap: 16, marginTop: 6, fontSize: 11.5 }}>
              {progSegments.map(s => (
                <span key={s.label} className="row" style={{ gap: 4 }}>
                  <i style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: s.color }} />
                  {s.label} {nf(s.n)} <span className="dim">{pct((s.n / Math.max(1, progTotal)) * 100, 0)}</span>
                </span>
              ))}
            </div>
          </>)}
        </Card>

        <Card title="样本" sub={`${items.length} 条 · 点链路 ID 查看详情，可直接判定`}>
          {loading ? <SkeletonRows n={6} /> : items.length === 0 ? (
            <Empty main={status === 'pending' ? '没有待复核样本' : '没有匹配的样本'}
              why="在「LLM 链路」里挑一条调用点「加入标注队列」，样本就会出现在这里"
              action={<button className="btn btn-primary" onClick={() => nav('/llm/traces')}>去 LLM 链路挑样本</button>} />
          ) : (
            <Table<AAnnotationItem> dense
              rowTone={r => (r.status === 'fail' ? 'bad' : r.status === 'pass' ? 'ok' : 'warn')}
              widths={{ trace_id: '11.5%', queue: '10.5%', service: '9.5%', score: '6%', reason: '12%', status: '7%', lock: '13%', assignee: '9%', created_ms: '8.5%', act: '13%' }}
              cols={[
                { key: 'trace_id', label: '链路', render: r => (
                  <a className="mono link" href={`#/llm/traces/${encodeURIComponent(r.trace_id)}`} title={`${r.trace_id}（中键 / ⌘ 点击新标签打开）`} onClick={e => {
                    e.stopPropagation();
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                    e.preventDefault();
                    nav('/llm/traces/' + encodeURIComponent(r.trace_id));
                  }}>{r.trace_id.slice(-12)}</a>
                ) },
                { key: 'queue', label: '队列', render: r => <Pill state="plain">{QUEUE_LABEL[r.queue] ?? r.queue}</Pill> },
                { key: 'service', label: '服务', render: r => <span className="mono" title={r.service || ''}>{r.service || '—'}</span> },
                { key: 'score', label: '分数', right: true, render: r => (r.score > 0 ? r.score.toFixed(2) : '—') },
                { key: 'reason', label: '入队原因', render: r => <span className="dim clamp1" title={r.reason || ''} style={{ maxWidth: 320 }}>{r.reason || '—'}</span> },
                { key: 'status', label: '状态', render: r => <Pill state={r.status === 'pass' ? 'ok' : r.status === 'fail' ? 'bad' : 'warn'}>{r.status === 'pass' ? '通过' : r.status === 'fail' ? '失败' : '待复核'}</Pill> },
                // 领取锁：我自己的锁 vs 别人锁定（带剩余分钟），避免两个人同时复核同一条
                { key: 'lock', label: '锁', render: r => {
                  if (!r.locked_until_ms) return <span className="dim">—</span>;
                  const left = lockLeftMin(r);
                  return r.locked_by_me
                    ? <Pill state="ok">我锁定 · 剩 {left} 分</Pill>
                    : <span title={`${r.locked_by ?? '他人'} 正在复核，5 分钟租约到期后释放`}><Pill state="warn">{r.locked_by || '他人'} · 剩 {left} 分</Pill></span>;
                } },
                // A7：指派复核人（点一下就地输入，Enter/失焦保存，Esc 取消）
                { key: 'assignee', label: '指派', render: r => (assignId === r.id ? (
                  <input className="input" autoFocus value={assignDraft} aria-label="指派复核人" placeholder="复核人" style={{ height: 22, width: 110, fontSize: 11.5 }}
                    onClick={e => e.stopPropagation()}
                    onChange={e => setAssignDraft(e.target.value)}
                    onBlur={() => { void saveAssignee(r); }}
                    onKeyDown={e => {
                      if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
                      if (e.key === 'Escape') { assignCancel.current = true; e.currentTarget.blur(); }
                    }} />
                ) : (
                  <button className="linkbtn" style={{ height: 22, fontSize: 11.5 }} disabled={busy === r.id}
                    title={r.assignee ? `当前指派：${r.assignee}（点击修改，留空保存=取消指派）` : '点击指派复核人'}
                    onClick={e => { e.stopPropagation(); setAssignDraft(r.assignee ?? ''); setAssignId(r.id); }}>
                    {r.assignee || <span className="dim">未指派</span>}
                  </button>
                )) },
                { key: 'created_ms', label: '加入时间', render: r => <span className="mono dim">{ts(r.created_ms)}</span> },
                { key: 'act', label: '操作', render: r => (
                  <span className="row" style={{ gap: 6 }}>
                    <button className="linkbtn" style={{ height: 22, fontSize: 11 }}
                      disabled={busy === r.id || r.status === 'pass'}
                      onClick={async e => { e.stopPropagation(); await decide(r, 'pass'); }}>通过</button>
                    <button className="linkbtn" style={{ height: 22, fontSize: 11 }}
                      disabled={busy === r.id || r.status === 'fail'}
                      onClick={async e => { e.stopPropagation(); await decide(r, 'fail'); }}>判失败</button>
                  </span>
                ) },
              ]}
              rows={items} />
          )}
          {items.length > 0 && (
            <div className="row" style={{ gap: 8, marginTop: 8 }}>
              <input className="input" style={{ flex: 1, maxWidth: 420 }} value={note}
                aria-label="复核备注" onChange={e => setNote(e.target.value)} placeholder="复核备注（可选，随判定一起保存）" />
              <span className="dim" style={{ fontSize: 11.5 }}>判定会写入审计并生成人工评分</span>
            </div>
          )}
        </Card>

        {progTotal > 0 ? (
          <NextSteps items={[
            ['去 LLM 链路挑样本', () => nav('/llm/traces')],
            ['看评分记录', () => nav('/quality?tab=scores')],
          ]} />
        ) : null}
      </div>
    </PageWrap>
  );
}
