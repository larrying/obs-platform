import { useEffect, useState } from 'react';
import { agentApi, type AProblem } from '../data/agentApi';
import { Card, Drawer, Empty, PageWrap, Pill, SkeletonRows, Table, TitleRow } from '../ui';

const STATUS: Record<string, { label: string; state: 'bad' | 'warn' | 'ok' | 'plain' }> = {
  open: { label: '活跃', state: 'bad' },
  ack: { label: '已确认', state: 'warn' },
  closed: { label: '已恢复', state: 'ok' },
};

const W: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];

export default function Problems() {
  const [win, setWin] = useState('6h');
  const [rows, setRows] = useState<AProblem[]>([]);
  const [showClosed, setShowClosed] = useState(false);
  const [sel, setSel] = useState<AProblem | null>(null);
  const [loading, setLoading] = useState(true);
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
          {loading ? <SkeletonRows n={6} /> : rows.length === 0 ? <Empty main="没有活跃问题" why="当前窗口内未触发规则" /> : (
            <Table<AProblem>
              rowTone={r => (r.severity === 'critical' ? 'bad' : r.severity === 'warning' ? 'warn' : undefined)}
              cols={[
                { key: 'severity', label: '级别', render: r => <Pill state={r.severity === 'critical' ? 'bad' : r.severity === 'warning' ? 'warn' : 'nodata'}>{r.severity === 'critical' ? 'CRITICAL' : r.severity === 'warning' ? 'WARN' : 'INFO'}</Pill> },
                { key: 'title', label: '问题' },
                { key: 'service', label: '对象' },
                { key: 'impact', label: '影响' },
                { key: 'status', label: '状态', render: r => { const m = STATUS[r.status] ?? { label: r.status, state: 'plain' as const }; return <Pill state={m.state}>{m.label}</Pill>; } },
              ]}
              rows={showClosed ? rows : rows.filter(r => r.status !== 'closed')}
              onRow={setSel}
            />
          )}
        </Card>
      </div>
      {sel && (
        <Drawer title={sel.title} onClose={() => setSel(null)}>
          <div className="pad" style={{ paddingTop: 12 }}>
            <div className="row" style={{ gap: 8, marginBottom: 10 }}>
              <Pill state={sel.severity === 'critical' ? 'bad' : 'warn'}>{sel.severity}</Pill>
              <Pill state="plain">{sel.status}</Pill>
            </div>
            <dl className="kv" style={{ padding: 0 }}>
              <dt>服务</dt><dd>{sel.service}</dd>
              <dt>影响</dt><dd>{sel.impact ?? '—'}</dd>
              <dt>根因</dt><dd>{sel.root_cause ?? '—'}</dd>
              <dt>证据</dt><dd className="mono" style={{ whiteSpace: 'pre-wrap' }}>{sel.evidence ?? '—'}</dd>
            </dl>
          </div>
        </Drawer>
      )}
    </PageWrap>
  );
}
