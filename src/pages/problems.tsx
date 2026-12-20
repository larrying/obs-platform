// 错误追踪列表：按「服务 / 类型 / 消息」分组的错误表（对齐 SigNoz Errors 第一层）。
// 诊断（根因/证据/候选）不在这一屏 —— 点一行进详情页看堆栈与关联链路。
import { errText, useUrlState } from '../hooks';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AskAI } from '../components/AskAI';
import { setCopilotFacts } from '../data/copilot';
import { agentApi } from '../data/agentApi';
import { categoryLabelOf, groupMetaOf, type AProblemRow, type ErrorGroupMeta } from '../components/errors/grouping';
import { Card, Empty, ErrorState, nf, PageWrap, SeverityPill, SkeletonRows, StatusPill, Table, TimeRange, TitleRow, toast, ts, tsFull } from '../ui';

/** 列表行 = 接口返回的问题 + 分组列文案（类型/消息/影响面的回落规则集中在 grouping.ts）。 */
type ProblemRow = AProblemRow & { meta: ErrorGroupMeta };

export default function Problems() {
  const nav = useNavigate();
  const [winObj, setWinObj] = useUrlState({ win: '6h', q: '', sev: '全部', cat: '全部', all: '' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v });
  const [rows, setRows] = useState<AProblemRow[]>([]);
  const showClosed = winObj.all === '1';
  const setShowClosed = (fn: (v: boolean) => boolean) => setWinObj({ all: fn(showClosed) ? '1' : '' });
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const q = winObj.q;
  const sev = winObj.sev;
  const cat = winObj.cat;
  const setQ = (v: string) => setWinObj({ q: v });
  const setSev = (v: string) => setWinObj({ sev: v });
  const setCat = (v: string) => setWinObj({ cat: v });
  const [multi, setMulti] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const view: ProblemRow[] = rows
    .filter(r => (showClosed ? true : r.status !== 'closed' && r.status !== 'ignored'))
    .filter(r => (sev === '全部' ? true : r.severity === sev))
    .filter(r => (cat === '全部' ? true : categoryLabelOf(r) === cat))
    .map(r => ({ ...r, meta: groupMetaOf(r) }))
    .filter(r => (!q ? true : (r.meta.message + ' ' + r.meta.service + ' ' + r.meta.type + ' ' + (r.root_cause ?? '')).toLowerCase().includes(q.toLowerCase())));
  const cats = ['全部', ...Array.from(new Set(rows.map(categoryLabelOf)))];
  useEffect(() => {
    setCopilotFacts({ chips: [`${showClosed ? `${view.length} 个问题` : `${view.length} 个活跃问题`}`, `${win} 窗口`] });
  }, [view.length, win]);
  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.problems(win)
      // 接口返回的是 store.Problem 全量字段，AProblem 只声明了子集（见 grouping.ts 的说明）
      .then(r => { if (alive) { setRows((r.problems ?? []) as AProblemRow[]); setErr(''); } })
      .catch(e => alive && setErr(errText(e)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win, tick]);
  return (
    <PageWrap>
      <TitleRow title="异常" actions={<><button className="btn btn-ghost" onClick={() => setShowClosed(v => !v)}>{showClosed ? '只看活跃' : '含已恢复/已忽略'}</button><span className="dim" style={{ fontSize: 12 }}>{rows.filter(r => r.status !== 'closed' && r.status !== 'ignored').length} 个活跃</span></>} />
      <div className="queryrow">
        <TimeRange value={win} onChange={setWin} />
        <input className="input" style={{ maxWidth: 280 }} value={q} onChange={e => setQ(e.target.value)} placeholder="搜索服务 / 类型 / 消息 / 根因…" />
        <select className="btn" style={{ height: 26 }} value={sev} onChange={e => setSev(e.target.value)}>
          {['全部', 'critical', 'warning', 'info'].map(x => <option key={x} value={x}>{x === '全部' ? '全部级别' : x}</option>)}
        </select>
        <select className="btn" style={{ height: 26 }} value={cat} onChange={e => setCat(e.target.value)}>
          {cats.map(x => <option key={x} value={x}>{x === '全部' ? '全部类别' : x}</option>)}
        </select>
        <button className="btn btn-ghost" onClick={() => nav('/problems/compare')} title="把当前窗口与上一周期并排对比">窗口对比</button>
        <button className="btn btn-ghost" onClick={() => { setMulti(v => !v); setPicked(new Set()); }}>{multi ? '退出对比' : '对比问题'}</button>
        {multi && picked.size >= 2 && <button className="btn btn-primary" onClick={() => nav('/problems/compare?ids=' + Array.from(picked).join(','))}>对比 {picked.size} 个</button>}
        {multi && picked.size > 0 && <button className="btn btn-ghost" onClick={() => setPicked(new Set())}>清空 ({picked.size})</button>}
        <span className="spacer" />
        <button className="btn btn-ghost" onClick={() => {
          const head = 'severity,service,type,message,count,first,last,impact\n';
          const body = view.map(r => [r.severity, r.meta.service, r.meta.type, r.meta.message, String(r.count ?? 0),
            r.first_ms ? tsFull(r.first_ms) : '', r.last_ms ? tsFull(r.last_ms) : '', r.meta.impact]
            .map(x => `"${String(x).replace(/[",\n]/g, ' ')}"`).join(',')).join('\n');
          const blob = new Blob([head + body], { type: 'text/csv' });
          const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'problems.csv'; a.click();
          toast(`已导出 ${view.length} 行`);
        }}>导出 CSV</button>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <Card title="错误分组" sub={`${view.length} 组 · 服务 / 类型 / 消息聚合，点一行看堆栈与关联链路`}>
          {err ? <ErrorState msg={err} onRetry={() => { setErr(''); setTick(t => t + 1); }} /> : loading ? <SkeletonRows n={8} /> : view.length === 0 ? (
            <Empty main={showClosed ? '没有匹配的错误分组' : '没有活跃错误分组'}
              why={!showClosed && rows.length > 0
                ? `${rows.length} 条已恢复或被忽略 · 打开「含已恢复」查看`
                : '当前窗口内未达到问题检测阈值（同类错误 ≥ 20 次且错误率 ≥ 10%）。单条异常不会成为「问题」，可以直接看错误链路。'}
              action={<div className="row" style={{ gap: 8, marginTop: 4 }}>
                {!showClosed && rows.length > 0 && (
                  <button className="btn btn-primary" onClick={() => setShowClosed(() => true)}>查看已恢复（{rows.length}）</button>
                )}
                <button className="btn" data-testid="problems-to-error-traces"
                  onClick={() => nav('/traces?panel=table&filter=' + encodeURIComponent('status:error'))}>看错误链路</button>
                <button className="btn btn-ghost" onClick={() => nav('/topology')}>看服务地图</button>
              </div>} />
          ) : (
            <Table<ProblemRow>
              dense
              initialSort={{ key: 'count', dir: 'desc' }}
              rowTone={r => (r.severity === 'critical' ? 'bad' : r.severity === 'warning' ? 'warn' : undefined)}
              cols={[
                { key: 'service', label: '服务', render: r => (
                  <span className="mono clamp1" style={{ maxWidth: 180 }} title={r.meta.service}>{r.meta.service}</span>) },
                { key: 'type', label: '类型', render: r => (
                  <span className={'mono clamp1' + (r.meta.typeReported ? '' : ' dim')} style={{ maxWidth: 200 }}
                    title={r.meta.typeReported ? '上报的异常类型（证据里的 error_type）' : '该问题没有上报异常类型，这里显示问题类别'}>
                    {r.meta.type}
                  </span>) },
                { key: 'message', label: '消息', render: r => (
                  <span className="row" style={{ gap: 6 }}>
                    {multi && <input type="checkbox" readOnly checked={picked.has(r.id)} />}
                    <SeverityPill severity={r.severity} />
                    <span className="clamp1" style={{ maxWidth: 460 }}
                      title={r.meta.messageReported ? '上报的异常消息（证据里的 error_msg）' : '问题标题（该问题没有上报异常消息）'}>
                      {r.meta.message}
                    </span>
                  </span>) },
                { key: 'count', label: '次数', right: true, sortable: true, render: r => nf(Number(r.count ?? 0)) },
                { key: 'first_ms', label: '首次 / 最近', sortable: true, render: r => (
                  <span className="mono" title={r.first_ms && r.last_ms ? `首次 ${tsFull(r.first_ms)} · 最近 ${tsFull(r.last_ms)}` : '时间未上报'}>
                    {r.first_ms ? ts(r.first_ms) : '—'}<span className="dim"> → </span>{r.last_ms ? ts(r.last_ms) : '—'}
                  </span>) },
                { key: 'impact', label: '影响面', render: r => (
                  <span className="clamp1" style={{ maxWidth: 380 }} title={r.meta.impact}>{r.meta.impact}</span>) },
                { key: 'status', label: '状态', render: r => <StatusPill status={r.status} /> },
              ]}
              rows={view}
              rowActions={r => (
                <span className="row" style={{ gap: 6 }}>
                  <AskAI compact
                    entity={{ kind: '问题', label: r.title.slice(0, 18), to: '/problems/' + r.id }}
                    prompt={`问题「${r.title}」（${r.meta.service}，${r.severity}）的根因是什么？先做什么能止血？`}
                    facts={{ chips: [`${view.length} 个活跃问题`, `${win} 窗口`] }} />
                  <button className="linkbtn" style={{ height: 22, fontSize: 11 }}
                    disabled={busy || r.status !== 'open'}
                    title={r.status !== 'open' ? '只有 open 状态可以确认' : '确认后从活跃列表移除'}
                    onClick={async e => {
                      e.stopPropagation();
                      setBusy(true);
                      try { await agentApi.ackProblem(r.id); toast('已确认'); setTick(t => t + 1); }
                      catch (err) { toast('确认失败：' + errText(err)); }
                      finally { setBusy(false); }
                    }}>确认</button>
                  <button className="linkbtn" style={{ height: 22, fontSize: 11 }}
                    disabled={busy || r.status === 'closed'}
                    title={r.status === 'closed' ? '已经关闭' : '关闭后进入已恢复列表'}
                    onClick={async e => {
                      e.stopPropagation();
                      setBusy(true);
                      try { await agentApi.closeProblem(r.id); toast('已关闭'); setTick(t => t + 1); }
                      catch (err) { toast('关闭失败：' + errText(err)); }
                      finally { setBusy(false); }
                    }}>关闭</button>
                </span>
              )}
              onRow={r => (multi ? setPicked(p => { const n = new Set(p); n.has(r.id) ? n.delete(r.id) : n.add(r.id); return n; }) : nav('/problems/' + r.id))}
            />
          )}
        </Card>
      </div>
    </PageWrap>
  );
}
