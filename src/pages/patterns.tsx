import { useEffect, useState } from 'react';
import { agentApi, type APattern } from '../data/agentApi';
import { Card, Empty, PageWrap, SkeletonRows, Table, TitleRow, ms, nf, pct } from '../ui';

const W: [string, string][] = [['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];

export default function Patterns() {
  const [win, setWin] = useState('24h');
  const [rows, setRows] = useState<APattern[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.patterns(win).then(r => alive && setRows(r.patterns ?? [])).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win]);
  return (
    <PageWrap>
      <TitleRow title="话题" actions={<span className="dim" style={{ fontSize: 12 }}>{rows.length} 个话题</span>} />
      <div className="queryrow"><div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div></div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <Card title="话题聚类" sub="按链路内容归类，看用户在问什么">
          {loading ? <SkeletonRows n={8} /> : rows.length === 0 ? <Empty main="没有话题" why="当前窗口链路不足" /> : (
            <Table<APattern>
              dense
              cols={[
                { key: 'topic', label: '话题' },
                { key: 'subtopic', label: '子话题', render: r => r.subtopic || '—' },
                { key: 'count', label: '链路', right: true, sortable: true, render: r => nf(r.count) },
                { key: 'errors', label: '错误', right: true, render: r => (r.errors ? <span style={{ color: 'var(--bad)' }}>{r.errors}</span> : '0') },
                { key: 'avg_ms', label: '平均耗时', right: true, render: r => ms(r.avg_ms) },
                { key: 'share', label: '占比', right: true, render: r => pct(r.share) },
              ]}
              rows={rows}
            />
          )}
        </Card>
      </div>
    </PageWrap>
  );
}
