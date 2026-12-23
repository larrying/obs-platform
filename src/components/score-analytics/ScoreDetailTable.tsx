// 评分明细：可排序的原始行（分析面板的每个数字都能在这张表里手算复核）。
// trace_id 可点 → /trace/<id>；同一行同时给出 evaluator / score / label / 来源 / 时间。
import { useNavigate } from 'react-router-dom';
import { Table, ts } from '../../ui';
import { scoreLabelText } from '../../lib/scores';
import type { ScoreRow } from './api';

const SOURCE_TEXT: Record<string, string> = {
  rule: '规则', llm: '模型评审', judge: '模型评审', human: '人工', external: '外部', dataset: '数据集',
};

export function ScoreDetailTable({ rows }: { rows: ScoreRow[] }) {
  const nav = useNavigate();
  return (
    <div data-testid="sa-table">
      <Table<ScoreRow>
        dense
        rows={rows}
        onRow={r => nav(`/llm/traces/${encodeURIComponent(r.trace_id)}`)}
        initialSort={{ key: 'ts_ms', dir: 'desc' }}
        cols={[
          {
            key: 'trace_id', label: '链路 ID', sortable: true,
            render: r => <span className="mono" style={{ color: 'var(--primary)' }} title={`打开链路 ${r.trace_id}`}>{r.trace_id}</span>,
          },
          { key: 'evaluator', label: '评估器', sortable: true, render: r => <span className="mono">{r.evaluator}</span> },
          {
            key: 'score', label: '分数', sortable: true, right: true,
            render: r => <span className="num mono">{r.score.toFixed(3)}</span>,
          },
          { key: 'label', label: '结论', sortable: true, render: r => scoreLabelText(r.label) },
          { key: 'source', label: '来源', sortable: true, render: r => (r.source ? (SOURCE_TEXT[r.source] ?? r.source) : '—') },
          { key: 'ts_ms', label: '时间', sortable: true, render: r => (r.ts_ms ? ts(r.ts_ms) : '—') },
        ]}
      />
    </div>
  );
}
