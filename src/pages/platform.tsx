import { useEffect, useState } from 'react';
import { agentApi, type AAudit, type AStorage, type Row } from '../data/agentApi';
import { Card, Empty, PageWrap, SkeletonRows, Table, TabRow, TitleRow, nf, pct, ts } from '../ui';

export default function Platform() {
  const [tab, setTab] = useState('cost');
  const [cost, setCost] = useState<Row[]>([]);
  const [st, setSt] = useState<AStorage | null>(null);
  const [audit, setAudit] = useState<AAudit[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true; setLoading(true);
    Promise.all([agentApi.cost('24h'), agentApi.storage(), agentApi.audit('168h')])
      .then(([c, s, a]) => { if (!alive) return; setCost(c.by_agent ?? []); setSt(s); setAudit(a.audit ?? []); })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, []);

  return (
    <PageWrap>
      <TitleRow title="平台" />
      <TabRow tabs={[['cost', '成本'], ['storage', '存储'], ['audit', '审计', audit.length]]} value={tab} onChange={setTab} />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {tab === 'cost' && (
          <Card title="成本分摊" sub={`${cost.length} 个 Agent · 近 24 小时`}>
            {loading ? <SkeletonRows n={5} /> : cost.length === 0 ? <Empty main="没有成本数据" why="当前窗口没有模型调用" /> : (
              <Table<Row> dense cols={[
                { key: 'key', label: 'Agent' },
                { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(r.count) },
                { key: 'tokens', label: 'Token', right: true, sortable: true, render: r => nf(r.tokens) },
                { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => `$${r.cost_usd.toFixed(2)}` },
                { key: 'share', label: '占比', right: true, render: r => pct(r.share) },
              ]} rows={cost} />
            )}
          </Card>
        )}
        {tab === 'storage' && (
          <Card title="存储" sub={st ? `${st.driver} · 元数据 ${st.retention.metadata_days} 天 / 内容 ${st.retention.content_days} 天` : ''}>
            {loading ? <SkeletonRows n={6} /> : !st ? <Empty main="没有存储信息" why="" /> : (
              <Table dense cols={[
                { key: 'name', label: '表' },
                { key: 'rows', label: '行数', right: true, sortable: true, render: r => nf(Number(r.rows)) },
                { key: 'bytes', label: '体积', right: true, sortable: true, render: r => `${(Number(r.bytes) / 1048576).toFixed(1)} MB` },
                { key: 'newest_ms', label: '最新数据', render: r => (Number(r.newest_ms) ? ts(Number(r.newest_ms)) : '—') },
              ]} rows={st.tables as unknown as Record<string, unknown>[]} />
            )}
          </Card>
        )}
        {tab === 'audit' && (
          <Card title="审计" sub="近 7 天">
            {loading ? <SkeletonRows n={5} /> : audit.length === 0 ? <Empty main="没有审计记录" why="开启鉴权后，所有写操作都会留痕" /> : (
              <Table dense cols={[
                { key: 'ts_ms', label: '时间', render: r => ts(Number(r.ts_ms)) },
                { key: 'actor', label: '操作者' },
                { key: 'action', label: '动作' },
                { key: 'target', label: '对象' },
              ]} rows={audit as unknown as Record<string, unknown>[]} />
            )}
          </Card>
        )}
      </div>
    </PageWrap>
  );
}
