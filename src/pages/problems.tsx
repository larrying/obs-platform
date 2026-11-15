import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, type AProblem } from '../data/agentApi';
import { Card, Drawer, Empty, PageWrap, Pill, SkeletonRows, StatusPill, Table, TitleRow, toast } from '../ui';


const W: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];

export default function Problems() {
  const nav = useNavigate();
  const [win, setWin] = useState('6h');
  const [rows, setRows] = useState<AProblem[]>([]);
  const [showClosed, setShowClosed] = useState(false);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState<AProblem | null>(null);
  const [loading, setLoading] = useState(true);
  const view = showClosed ? rows : rows.filter(r => r.status !== 'closed');
  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.problems(win).then(r => alive && setRows(r.problems ?? [])).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win]);
  return (
    <PageWrap>
      <TitleRow title="问题" actions={<><button className="btn btn-ghost" onClick={() => setShowClosed(v => !v)}>{showClosed ? '只看活跃' : '含已恢复'}</button><span className="dim" style={{ fontSize: 12 }}>{rows.filter(r => r.status !== 'closed').length} 个活跃</span></>} />
      <div className="queryrow"><div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div></div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <Card title="自动诊断" sub="规则引擎 + 根因分析">
          {loading ? <SkeletonRows n={6} /> : view.length === 0 ? (
            <Empty main={showClosed ? '没有匹配的问题' : '没有活跃问题'}
              why={!showClosed && rows.length > 0 ? `${rows.length} 条已恢复 · 点右上「含已恢复」查看` : '当前窗口内未触发规则'} />
          ) : (
            <Table<AProblem>
              rowTone={r => (r.severity === 'critical' ? 'bad' : r.severity === 'warning' ? 'warn' : undefined)}
              cols={[
                { key: 'severity', label: '级别', render: r => <Pill state={r.severity === 'critical' ? 'bad' : r.severity === 'warning' ? 'warn' : 'nodata'}>{r.severity === 'critical' ? 'CRITICAL' : r.severity === 'warning' ? 'WARN' : 'INFO'}</Pill> },
                { key: 'title', label: '问题' },
                { key: 'service', label: '对象' },
                { key: 'impact', label: '影响' },
                { key: 'status', label: '状态', render: r => <StatusPill status={r.status} /> },
              ]}
              rows={view}
              onRow={r => nav('/problems/' + r.id)}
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
                  try { await agentApi.commentProblem(sel.id, comment.trim()); toast('已提交'); setComment(''); } finally { setBusy(false); }
                }}>提交</button>
              </div>
            </div>
          </div>
        </Drawer>
      )}
    </PageWrap>
  );
}
