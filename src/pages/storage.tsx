// 存储与保留：表清单 / 聚合滞后 / 保留口径 / 校验聚合
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, type AStorage } from '../data/agentApi';
import { errText } from '../hooks';
import { Card, Empty, ErrorState, Kpi, NextSteps, PageWrap, Pill, SkeletonRows, Table, TitleRow, nf, toast, ts } from '../ui';

export default function Storage() {
  const nav = useNavigate();
  const [st, setSt] = useState<AStorage | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [verify, setVerify] = useState<{ repaired?: number; at?: number } | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr('');
    agentApi.storage()
      .then(s => { if (alive) setSt(s); })
      .catch(e => alive && setErr(errText(e)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [tick]);

  // 保留口径只有一处：元数据 / 内容 / 原始明细。原来三处各写一套（30 天 / 7 天 / 3h）。
  const retention = st
    ? `元数据 ${st.retention.metadata_days} 天 · 内容 ${st.retention.content_days} 天 · 原始明细 ${st.retention_keep ?? '3h'}`
    : '';

  const runVerify = async () => {
    if (!window.confirm('校验会重写不一致的分钟桶（写操作，会记入审计）。继续？')) return;
    try {
      const r = await agentApi.rollupVerify();
      setVerify({ repaired: r.repaired, at: Date.now() });
      toast(`已校验并修复 ${r.repaired ?? 0} 个分钟桶`);
      setTick(t => t + 1);
    } catch (e) { toast('校验失败：' + errText(e)); }
  };

  return (
    <PageWrap>
      <TitleRow title="存储与保留"
        actions={<span className="dim" style={{ fontSize: 12 }}>{st ? `${st.driver} · ${retention}` : ''}</span>} />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {err ? <Card title="存储"><ErrorState msg={err} onRetry={() => setTick(t => t + 1)} /></Card> : loading ? <SkeletonRows n={6} /> : !st ? (
          <Empty main="没有存储信息" why="存储尚未初始化" />
        ) : (
          <>
            {(st.warnings ?? []).length > 0 && (
              <div className="banner-warn" style={{ padding: '8px 10px', marginBottom: 10, borderRadius: 4, border: '1px solid #f3d3e4' }}>
                {(st.warnings ?? []).map((w, i) => <div key={i} style={{ fontSize: 12, color: 'var(--bad)' }}>⚠ {w}</div>)}
              </div>
            )}
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label="未聚合分钟" value={nf(st.ungrouped_minutes ?? 0)} tone={(st.ungrouped_minutes ?? 0) > 5 ? 'warn' : 'neutral'} foot="越大说明看板越可能落后" actions={false} />
              <Kpi label="聚合延迟" value={`${Math.round((st.rollup_lag_ms ?? 0) / 1000)}s`} foot="最大 bucket 与当前时间差" actions={false} />
              <Kpi label="库文件" value={st.total_bytes ? bytes(st.total_bytes) : '—'} foot={retention} actions={false} />
              <Kpi label="总行数" value={nf(st.tables.reduce((a, t) => a + t.rows, 0))} actions={false} />
            </div>

            <Card title="表清单" sub={`${st.tables.length} 张 · 保留：${retention}`}
              right={<div className="row" style={{ gap: 8 }}>
                {verify && <span className="dim" style={{ fontSize: 11.5 }}>上次校验：{ts(verify.at ?? 0)} · 修复 {verify.repaired ?? 0} 分钟</span>}
                <button className="btn" onClick={runVerify} title="重算不一致的分钟桶（会写审计）">校验聚合</button>
              </div>}>
              <Table dense cols={[
                { key: 'name', label: '表', render: r => <span className="mono">{String(r.name)}</span> },
                { key: 'rows', label: '行数', right: true, sortable: true, render: r => nf(Number(r.rows)) },
                { key: 'bytes', label: '体积', right: true, sortable: true, render: r => bytes(Number(r.bytes)) },
                { key: 'newest_ms', label: '最新数据', render: r => (Number(r.newest_ms) ? ts(Number(r.newest_ms)) : '—') },
              ]} rows={st.tables as unknown as Record<string, unknown>[]} />
            </Card>

            <div className="dim" style={{ fontSize: 11.5, marginTop: 8 }}>
              保留策略：原始明细按短窗口保留（默认 3h）以保证查询速度；元数据与内容按天保留。
              超期数据由 <span className="mono">obs prune</span> 清理（可配 cron）。
            </div>
          </>
        )}
        <NextSteps items={[
          ['看成本与用量', () => nav('/cost')],
          ['回数据源接入', () => nav('/datasources')],
        ]} />
      </div>
    </PageWrap>
  );
}

function bytes(b: number) {
  if (!b) return '—';
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

void Pill;
