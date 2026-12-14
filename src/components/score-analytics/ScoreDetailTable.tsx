// 评分明细：可排序的原始行（分析面板的每个数字都能在这张表里手算复核）。
// trace_id 可点 → /trace/<id>；同一行同时给出 evaluator / score / label / 来源 / 时间。
import { useNavigate } from 'react-router-dom';
import { Table, ts } from '../../ui';
import type { ScoreRow } from './api';

export function ScoreDetailTable({ rows }: { rows: ScoreRow[] }) {
  const nav = useNavigate();
  return (
    <div data-testid="sa-table">
      <Table<ScoreRow>
        dense
        rows={rows}
        onRow={r => nav(`/trace/${r.trace_id}?type=llm`)}
        initialSort={{ key: 'ts_ms', dir: 'desc' }}
        cols={[
          {
            key: 'trace_id', label: 'trace_id', sortable: true,
            render: r => <span className="mono" style={{ color: 'var(--primary)' }} title={`打开链路 ${r.trace_id}`}>{r.trace_id}</span>,
          },
          { key: 'evaluator', label: 'evaluator', sortable: true, render: r => <span className="mono">{r.evaluator}</span> },
          {
            key: 'score', label: 'score', sortable: true, right: true,
            render: r => <span className="num mono">{r.score.toFixed(3)}</span>,
          },
          { key: 'label', label: 'label', sortable: true },
          { key: 'source', label: '来源', sortable: true, render: r => r.source || '—' },
          { key: 'ts_ms', label: '时间', sortable: true, render: r => (r.ts_ms ? ts(r.ts_ms) : '—') },
        ]}
      />
    </div>
  );
}
