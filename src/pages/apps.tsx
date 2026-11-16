import { errText, useUrlState } from '../hooks';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, type Row } from '../data/agentApi';
import { Card, ErrorState, ms, nf, pct, SkeletonRows, Table, TitleRow } from '../ui';

const WINDOWS: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];

export default function Apps() {
  const nav = useNavigate();
  const [winObj, setWinObj] = useUrlState({ win: '6h' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v });
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    agentApi.breakdown(win, 'service', { scope: 'trace' })
      .then(r => { if (alive) { setRows(r.rows ?? []); setErr(''); } })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win]);

  return (
    <div className="page">
      <TitleRow title="应用" actions={<span className="dim" style={{ fontSize: 12 }}>{rows.length} 个服务{rows.length >= 200 ? '（已截断）' : ''}</span>} />
      <div className="queryrow">
        <div className="seg">{WINDOWS.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <Card title="服务" sub={`${win} · 按请求统计（trace 级，不被子 span 稀释）· 最多显示前 200 个`}>
          {err ? <ErrorState msg={err} onRetry={() => { setErr(''); setWin(win); }} /> : loading ? <SkeletonRows n={6} /> : (
            <Table<Row>
              rowTone={r => (r.errors / Math.max(1, r.count) > 0.12 ? 'bad' : r.errors > 0 ? 'warn' : 'ok')}
              cols={[
                { key: 'key', label: '服务', render: r => <a onClick={e => { e.stopPropagation(); nav('/apps/' + r.key); }}>{r.key}</a> },
                { key: 'count', label: '请求', right: true, sortable: true, render: r => nf(r.count) },
                { key: 'errors', label: '错误率', right: true, sortable: true, render: r => pct((r.errors / Math.max(1, r.count)) * 100, 2) },
                { key: 'p95', label: 'p95', right: true, sortable: true, render: r => ms(r.p95) },
                { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => `$${r.cost_usd.toFixed(2)}` },
                { key: 'share', label: '占比', right: true, render: r => (
                  <span className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                    <span style={{ width: 60, height: 4, background: 'var(--surface-2)', borderRadius: 2 }}><i style={{ display: 'block', height: 4, width: `${Math.min(100, r.share)}%`, background: 'var(--brand)', borderRadius: 2 }} /></span>
                    {pct(r.share)}
                  </span>
                ) },
              ]}
              rows={rows}
              onRow={r => nav('/apps/' + r.key)}
            />
          )}
        </Card>
      </div>
    </div>
  );
}
