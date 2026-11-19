import { errText, useUrlState } from '../hooks';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AskAI } from '../components/AskAI';
import { setCopilotFacts } from '../data/copilot';
import { agentApi, type AProblem } from '../data/agentApi';
import { Card, Empty, ErrorState, nf, PageWrap, SeverityPill, SkeletonRows, StatusPill, Table, TimeRange, TitleRow, toast, ts } from '../ui';



export default function Problems() {
  const nav = useNavigate();
  const [winObj, setWinObj] = useUrlState({ win: '6h', q: '', sev: '全部', cat: '全部', all: '' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v });
  const [rows, setRows] = useState<AProblem[]>([]);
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

  const catOf = (r: AProblem) => {
    try { return String((JSON.parse(r.evidence ?? '{}') as { category?: string }).category ?? '其他'); } catch { return '其他'; }
  };
  const view = rows
    .filter(r => (showClosed ? true : r.status !== 'closed' && r.status !== 'ignored'))
    .filter(r => (sev === '全部' ? true : r.severity === sev))
    .filter(r => (cat === '全部' ? true : catOf(r) === cat))
    .filter(r => (!q ? true : (r.title + ' ' + (r.service ?? '') + ' ' + (r.root_cause ?? '')).toLowerCase().includes(q.toLowerCase())));
  const cats = ['全部', ...Array.from(new Set(rows.map(catOf)))];
  useEffect(() => {
    setCopilotFacts({ chips: [`${view.length} 个活跃问题`, `${win} 窗口`] });
  }, [view.length, win]);
  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.problems(win).then(r => { if (alive) { setRows(r.problems ?? []); setErr(''); } }).catch(e => alive && setErr(errText(e))).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win, tick]);
  return (
    <PageWrap>
      <TitleRow title="错误追踪" actions={<><button className="btn btn-ghost" onClick={() => setShowClosed(v => !v)}>{showClosed ? '只看活跃' : '含已恢复/已忽略'}</button><span className="dim" style={{ fontSize: 12 }}>{rows.filter(r => r.status !== 'closed').length} 个活跃</span></>} />
      <div className="queryrow">
        <TimeRange value={win} onChange={setWin} />
        <input className="input" style={{ maxWidth: 260 }} value={q} onChange={e => setQ(e.target.value)} placeholder="搜索问题 / 服务 / 根因…" />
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
          const head = 'severity,title,service,status,root_cause\n';
          const body = view.map(r => [r.severity, r.title, r.service ?? '', r.status, (r.root_cause ?? '').replace(/[",\n]/g, ' ')].map(x => `"${x}"`).join(',')).join('\n');
          const blob = new Blob([head + body], { type: 'text/csv' });
          const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'problems.csv'; a.click();
          toast(`已导出 ${view.length} 行`);
        }}>导出 CSV</button>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <Card title="自动诊断" sub="规则引擎 + 根因分析">
          {err ? <ErrorState msg={err} onRetry={() => { setErr(''); setTick(t => t + 1); }} /> : loading ? <SkeletonRows n={6} /> : view.length === 0 ? (
            <Empty main={showClosed ? '没有匹配的问题' : '没有活跃问题'}
              why={!showClosed && rows.length > 0
                ? `${rows.length} 条已恢复 · 打开「含已恢复」查看`
                : '当前窗口内未达到问题检测阈值（连续错误率 > 5% 且持续 2 分钟）。想先看原始错误？'}
              action={<div className="row" style={{ gap: 8, marginTop: 4 }}>
                {!showClosed && rows.length > 0 && (
                  <button className="btn btn-primary" onClick={() => setShowClosed(() => true)}>查看已恢复（{rows.length}）</button>
                )}
                <button className="btn" onClick={() => nav('/traces?query=' + encodeURIComponent('status:error'))}>看错误链路</button>
                <button className="btn btn-ghost" onClick={() => nav('/topology')}>看服务地图</button>
              </div>} />
          ) : (
            <Table<AProblem>
              rowTone={r => (r.severity === 'critical' ? 'bad' : r.severity === 'warning' ? 'warn' : undefined)}
              cols={[
                { key: 'severity', label: '级别', render: r => <SeverityPill severity={r.severity} /> },
                { key: 'title', label: '问题', render: r => <span className="row" style={{ gap: 6 }}>{multi && <input type="checkbox" readOnly checked={picked.has(r.id)} />}{r.title}</span> },
                { key: 'service', label: '对象' },
                { key: 'impact', label: '影响', render: r => <span className="clamp1" style={{ maxWidth: 420 }}>{r.impact ?? '—'}</span> },
                { key: 'status', label: '状态', render: r => <StatusPill status={r.status} /> },
                { key: 'assignee', label: '负责人', render: r => (r.assignee ? <span>{r.assignee}</span> : <span className="dim">未指派</span>) },
                { key: 'first_ms', label: '首见', right: true, render: r => (r.first_ms ? ts(r.first_ms) : '—') },
                { key: 'count', label: '次数', right: true, sortable: true, render: r => nf(Number(r.count ?? 0)) },
                { key: 'last_ms', label: '最近', right: true, render: r => (r.last_ms ? ts(r.last_ms) : '—') },
              ]}
              rows={view}
              rowActions={r => (
                <span className="row" style={{ gap: 6 }}>
                  <AskAI compact
                    entity={{ kind: '问题', label: r.title.slice(0, 18), to: '/problems/' + r.id }}
                    prompt={`问题「${r.title}」（${r.service}，${r.severity}）的根因是什么？先做什么能止血？`}
                    facts={{ chips: [`${view.length} 个活跃问题`, `${win} 窗口`] }} />
                  <button className="btn btn-ghost" style={{ height: 22, fontSize: 11 }}
                    disabled={busy || r.status !== 'open'}
                    title={r.status !== 'open' ? '只有 open 状态可以确认' : '确认后从活跃列表移除'}
                    onClick={async e => {
                      e.stopPropagation();
                      setBusy(true);
                      try { await agentApi.ackProblem(r.id); toast('已确认'); setTick(t => t + 1); }
                      catch (err) { toast('确认失败：' + errText(err)); }
                      finally { setBusy(false); }
                    }}>确认</button>
                  <button className="btn btn-ghost" style={{ height: 22, fontSize: 11 }}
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
