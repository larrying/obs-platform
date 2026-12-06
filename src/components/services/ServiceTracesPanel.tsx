// 服务详情 · 链路：该服务最近 N 条链路（GET /traces?service=<name>），点行进水瀑。
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { errText } from '../../hooks';
import { agentApi, type ATrace } from '../../data/agentApi';
import { Card, Empty, ErrorState, ms, nf, SkeletonRows, Table, ts, usd } from '../../ui';

const TRACE_LIMIT = 50;

export function ServiceTracesPanel({ name, win, type }: { name: string; win: string; type: string }) {
  const nav = useNavigate();
  const [traces, setTraces] = useState<ATrace[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [failOnly, setFailOnly] = useState(false);
  // 重试必须重发请求：只清 error 的话 effect 依赖没变，按钮点了不会有任何反应
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    agentApi.traceOf(win, name, TRACE_LIMIT)
      .then(r => {
        if (!alive) return;
        setTraces(r.traces ?? []);
        setTotal(r.total ?? 0);
        setError('');
      })
      .catch(e => { if (alive) setError(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [win, name, retry]);

  if (error) return <ErrorState msg={error} onRetry={() => setRetry(r => r + 1)} hint="链路取自 GET /traces?service=<name>" />;
  if (loading) return <SkeletonRows n={8} />;

  if (traces.length === 0) {
    return (
      <Empty
        main="窗口内没有该服务的链路"
        why={`${name} 在 ${win} 内没有 trace；换一个时间范围，或去链路探索按服务过滤。`}
        action={<div className="row" style={{ gap: 8 }}>
          <button className="btn btn-primary" onClick={() => nav('/traces?query=' + encodeURIComponent(`service:${name}`))}>去链路探索</button>
          <button className="btn" onClick={() => nav('/topology')}>看服务地图</button>
        </div>}
      />
    );
  }

  const failed = traces.filter(t => t.error_count > 0);
  const shown = failOnly ? failed : traces;

  return (
    <Card
      title="最近链路"
      sub={`窗口内共 ${nf(total)} 条 · 列出最近 ${traces.length} 条 · 点行看水瀑`}
      right={<label className="chk" style={{ fontSize: 11.5 }}>
        <input type="checkbox" checked={failOnly} onChange={e => setFailOnly(e.target.checked)} />仅看失败（{failed.length}）
      </label>}
    >
      {shown.length === 0 ? (
        <Empty main="最近 50 条里没有失败链路" why="取消勾选可以看全部链路" action={<button className="btn" onClick={() => setFailOnly(false)}>看全部链路</button>} />
      ) : (
        <Table<ATrace>
          dense
          rows={shown}
          rowTone={r => (r.error_count ? 'bad' : 'ok')}
          onRow={r => nav('/trace/' + r.trace_id + (type === 'llm' ? '?type=llm' : ''))}
          cols={[
            { key: 'trace_id', label: '链路 ID', render: r => <span className="mono" title={r.trace_id}>…{r.trace_id.slice(-12)}</span> },
            { key: 'name', label: '入口 span' },
            { key: 'duration_ms', label: '耗时', right: true, sortable: true, render: r => ms(r.duration_ms) },
            { key: 'span_count', label: 'Span', right: true, sortable: true },
            { key: 'error_count', label: '错误 span', right: true, sortable: true, render: r => (r.error_count ? <span style={{ color: 'var(--bad)', fontWeight: 700 }}>{r.error_count}</span> : '0') },
            { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => usd(r.cost_usd ?? 0) },
            { key: 'start_ms', label: '开始', render: r => <span className="mono">{ts(r.start_ms)}</span> },
          ]}
        />
      )}
    </Card>
  );
}
