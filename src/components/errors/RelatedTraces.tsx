// 关联链路列表：错误详情 → 出事的那条链路。
//
// 数据只来自 /problems/{id} 的 traces（服务端在问题窗口内先取错误链路、再取最慢链路采样，
// 见 server/internal/api/problem_detail.go），点行直接深链 #/trace/<id>。
import { useNavigate } from 'react-router-dom';
import type { ATrace } from '../../data/agentApi';
import { Empty, ms, Table, ts, usd } from '../../ui';

export function RelatedTraces({ traces, query }: { traces: ATrace[]; query?: string }) {
  const nav = useNavigate();

  if (traces.length === 0) {
    return (
      <Empty main="窗口内没有采样到相关链路"
        why="问题窗口内没有命中错误链路，也没有慢链路样本；可以放宽时间范围或直接按错误条件查链路"
        action={<button className="btn btn-ghost"
          onClick={() => nav('/traces?filter=' + encodeURIComponent(query || 'status:error'))}>按错误条件查链路</button>} />
    );
  }

  return (
    <Table<ATrace> dense
      rowTone={t => (t.error_count ? 'bad' : 'ok') as 'bad' | 'ok'}
      cols={[
        { key: 'trace_id', label: '链路 ID', render: t => <span className="mono" title={t.trace_id}>…{t.trace_id.slice(-12)}</span> },
        { key: 'service', label: '服务', render: t => <span className="mono">{t.service || '—'}</span> },
        { key: 'name', label: '操作', render: t => <span className="clamp1" style={{ maxWidth: 280 }} title={t.name}>{t.name || '—'}</span> },
        { key: 'start_ms', label: '开始', render: t => <span className="mono dim">{ts(t.start_ms)}</span> },
        { key: 'duration_ms', label: '耗时', right: true, sortable: true, render: t => ms(t.duration_ms) },
        { key: 'error_count', label: '错误', right: true, sortable: true, render: t => (t.error_count ? <span style={{ color: 'var(--bad)' }}>{t.error_count}</span> : '0') },
        { key: 'cost_usd', label: '成本', right: true, render: t => (t.cost_usd ? usd(t.cost_usd) : '—') },
      ]}
      rows={traces}
      rowActions={t => (
        <button className="linkbtn" style={{ height: 22, fontSize: 11 }} title="打开这条链路的瀑布图"
          onClick={() => nav('/trace/' + t.trace_id)}>打开链路 ›</button>
      )}
      onRow={t => nav('/trace/' + t.trace_id)} />
  );
}
