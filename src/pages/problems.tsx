import { errText, useUrlState } from '../hooks';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, type AProblem } from '../data/agentApi';
import { Card, Drawer, Empty, ErrorState, PageWrap, Pill, SkeletonRows, StatusPill, Table, TitleRow, nf, toast } from '../ui';


const W: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];

export default function Problems() {
  const nav = useNavigate();
  const [winObj, setWinObj] = useUrlState({ win: '6h', q: '', sev: '全部', cat: '全部', all: '' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v });
  const [rows, setRows] = useState<AProblem[]>([]);
  const showClosed = winObj.all === '1';
  const setShowClosed = (fn: (v: boolean) => boolean) => setWinObj({ all: fn(showClosed) ? '1' : '' });
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState<AProblem | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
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
    let alive = true; setLoading(true);
    agentApi.problems(win).then(r => { if (alive) { setRows(r.problems ?? []); setErr(''); } }).catch(e => alive && setErr(errText(e))).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win]);
  return (
    <PageWrap>
      <TitleRow title="问题" actions={<><button className="btn btn-ghost" onClick={() => setShowClosed(v => !v)}>{showClosed ? '只看活跃' : '含已恢复/已忽略'}</button><span className="dim" style={{ fontSize: 12 }}>{rows.filter(r => r.status !== 'closed').length} 个活跃</span></>} />
      <div className="queryrow">
        <div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div>
        <input className="input" style={{ maxWidth: 260 }} value={q} onChange={e => setQ(e.target.value)} placeholder="搜索问题 / 服务 / 根因…" />
        <select className="btn" style={{ height: 26 }} value={sev} onChange={e => setSev(e.target.value)}>
          {['全部', 'critical', 'warning', 'info'].map(x => <option key={x} value={x}>{x === '全部' ? '全部级别' : x}</option>)}
        </select>
        <select className="btn" style={{ height: 26 }} value={cat} onChange={e => setCat(e.target.value)}>
          {cats.map(x => <option key={x} value={x}>{x === '全部' ? '全部类别' : x}</option>)}
        </select>
        <button className="btn btn-ghost" onClick={() => { setMulti(v => !v); setPicked(new Set()); }}>{multi ? '退出对比' : '对比'}</button>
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
          {err ? <ErrorState msg={err} onRetry={() => { setErr(''); setWin(win); }} /> : loading ? <SkeletonRows n={6} /> : view.length === 0 ? (
            <Empty main={showClosed ? '没有匹配的问题' : '没有活跃问题'}
              why={!showClosed && rows.length > 0 ? `${rows.length} 条已恢复 · 点右上「含已恢复」查看` : '当前窗口内未触发规则'} />
          ) : (
            <Table<AProblem>
              rowTone={r => (r.severity === 'critical' ? 'bad' : r.severity === 'warning' ? 'warn' : undefined)}
              cols={[
                { key: 'severity', label: '级别', render: r => <Pill state={r.severity === 'critical' ? 'bad' : r.severity === 'warning' ? 'warn' : 'nodata'}>{r.severity === 'critical' ? 'CRITICAL' : r.severity === 'warning' ? 'WARN' : 'INFO'}</Pill> },
                { key: 'title', label: '问题', render: r => <span className="row" style={{ gap: 6 }}>{multi && <input type="checkbox" readOnly checked={picked.has(r.id)} />}{r.title}</span> },
                { key: 'service', label: '对象' },
                { key: 'impact', label: '影响', render: r => <span className="clamp1" style={{ maxWidth: 420 }}>{r.impact ?? '—'}</span> },
                { key: 'status', label: '状态', render: r => <StatusPill status={r.status} /> },
                { key: 'assignee', label: '负责人', render: r => (r.assignee ? <span>{r.assignee}</span> : <span className="dim">未指派</span>) },
                { key: 'first_ms', label: '首见', right: true, render: r => (r.first_ms ? new Date(r.first_ms).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—') },
                { key: 'count', label: '次数', right: true, sortable: true, render: r => nf(Number(r.count ?? 0)) },
                { key: 'last_ms', label: '最近', right: true, render: r => (r.last_ms ? new Date(r.last_ms).toLocaleTimeString('zh-CN', { hour12: false }) : '—') },
              ]}
              rows={view}
              onRow={r => (multi ? setPicked(p => { const n = new Set(p); n.has(r.id) ? n.delete(r.id) : n.add(r.id); return n; }) : nav('/problems/' + r.id))}
            />
          )}
        </Card>
      </div>
      {sel && (
        <Drawer title={sel.title} onClose={() => setSel(null)}>
          <div className="pad" style={{ paddingTop: 12 }}>
            <div className="row" style={{ gap: 8, marginBottom: 10 }}>
              <Pill state={sel.severity === 'critical' ? 'bad' : 'warn'}>{sel.severity === 'critical' ? '严重' : sel.severity === 'warning' ? '警告' : '提示'}</Pill>
              <StatusPill status={sel.status} />
            </div>
            <div className="row" style={{ gap: 8, marginBottom: 12 }}>
              <button className="btn" disabled={busy} onClick={async () => { setBusy(true); try { await agentApi.ackProblem(sel.id); toast('已确认'); } finally { setBusy(false); } }}>确认</button>
              <button className="btn" disabled={busy} onClick={async () => { setBusy(true); try { await agentApi.closeProblem(sel.id); toast('已关闭'); setSel(null); } finally { setBusy(false); } }}>关闭</button>
            </div>
            <dl className="kv" style={{ padding: 0 }}>
              <dt>服务</dt><dd>{sel.service}</dd>
              <dt>影响</dt><dd>{sel.impact ?? '—'}</dd>
              <dt>根因</dt><dd>{sel.root_cause ?? '—'}</dd>
              <dt>证据</dt><dd className="mono" style={{ whiteSpace: 'pre-wrap' }}>{sel.evidence ?? '—'}</dd>
            </dl>
            <div style={{ marginTop: 12 }}>
              <div className="dim" style={{ fontSize: 12, marginBottom: 6 }}>备注</div>
              <div className="row" style={{ gap: 8 }}>
                <input className="btn" style={{ flex: 1, textAlign: 'left' }} value={comment} onChange={e => setComment(e.target.value)} placeholder="记录处理结论…" />
                <button className="btn btn-primary" disabled={!comment.trim() || busy} onClick={async () => {
                  setBusy(true);
                  try { await agentApi.commentProblem(sel.id, comment.trim()); toast('已提交'); setComment(''); }
                  catch (e) { toast('提交失败：' + String((e as Error).message)); }
                  finally { setBusy(false); }
                }}>提交</button>
              </div>
            </div>
          </div>
        </Drawer>
      )}
    </PageWrap>
  );
}
