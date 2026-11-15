import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { logs as mockLogs, logHistogram, type LogRow } from '../data/mock';
import { Card, Drawer, Empty, Facets, Histogram, PageWrap, Pill, ResultsHeader, Table, TagChip, TitleRow, ts, tsFull } from '../ui';
import type { FacetGroup } from '../ui';

const W: [string, string][] = [['15m', '过去 15 分钟'], ['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时']];
const IDX: [string, string][] = [['all', '全部'], ['doris', 'Doris'], ['es', 'ES']];

export default function Logs() {
  const nav = useNavigate();
  const [win, setWin] = useState('1h');
  const [q, setQ] = useState('');
  const [idx, setIdx] = useState<'all' | 'doris' | 'es'>('all');
  const [group, setGroup] = useState('fields');
  const [sel, setSel] = useState<LogRow | null>(null);
  const [facet, setFacet] = useState<Record<string, string[]>>({});

  const rows = useMemo(() => {
    const all = mockLogs(win).filter(r => !q || (r.body + r.service + r.level).toLowerCase().includes(q.toLowerCase()));
    return all
      .filter(r => idx === 'all' || r.source === idx)
      .filter(r => Object.entries(facet).every(([g, vs]) => !vs.length || (g === '级别' ? vs.includes(r.level) : g === '服务' ? vs.includes(r.service) : g === '来源' ? vs.includes(r.source) : true)));
  }, [win, q, idx, facet]);
  const hist = useMemo(() => logHistogram(rows), [rows]);

  const facets: FacetGroup[] = [
    { title: '来源', items: (['doris', 'es'] as const).map(k => ({ label: k, count: rows.filter(r => r.source === k).length, on: (facet['来源'] ?? []).includes(k) })) },
    { title: '级别', items: (['ERROR', 'WARN', 'INFO'] as const).map(l => ({ label: l, count: rows.filter(r => r.level === l).length, on: (facet['级别'] ?? []).includes(l) })) },
    { title: '服务', items: [...new Set(rows.map(r => r.service))].map(s => ({ label: s, count: rows.filter(r => r.service === s).length, on: (facet['服务'] ?? []).includes(s) })) },
  ];

  return (
    <PageWrap>
      <TitleRow title={<span className="row" style={{ gap: 8 }}>日志<Pill state="plain">示例数据</Pill></span>} actions={<><button className="btn" disabled title="接入真实数据源后开放">保存视图</button><button className="btn btn-primary" disabled title="接入真实数据源后开放">新建告警</button></>} />
      <div className="queryrow">
        <div className="qbox">
          <span className="dim">搜索</span>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder='搜索内容 / 服务 / 级别' />
        </div>
        <div className="seg">{IDX.map(([k, l]) => <button key={k} className={k === idx ? 'on' : ''} onClick={() => setIdx(k as 'all' | 'doris' | 'es')}>{l}</button>)}</div>
        <div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l.replace('过去 ', '')}</button>)}</div>
      </div>
      <div className="ctrlrows">
        <div className="ctrlrow">
          <span className="ctrl-label">分组</span>
          <div className="seg" style={{ height: 28 }}>{[['fields', '字段'], ['patterns', '模式'], ['transactions', '事务']].map(([k, l]) => <button key={k} className={k === group ? 'on' : ''} onClick={() => setGroup(k)} style={{ padding: '0 10px' }}>{l}</button>)}</div>
          <span className="ctrl-hint">{group === 'fields' ? '按字段分组' : group === 'patterns' ? '变量段替换为 <*>' : '按链路聚合'}</span>
        </div>
      </div>
      <Histogram points={hist.map(h => ({ ts: h.ts, value: h.value }))} errors={hist.map(h => ({ ts: h.ts, value: h.errors }))} height={104} />
      <div className="split" style={{ flex: 1, minHeight: 0 }}>
        <Facets groups={facets} total={rows.length} onToggle={(g, v) => setFacet(f => {
          const cur = f[g] ?? [];
          return { ...f, [g]: cur.includes(v) ? cur.filter(x => x !== v) : [...cur, v] };
        })} />
        <div className="maincol">
          <ResultsHeader label={`${rows.length} 条`} right={<><button className="btn btn-ghost" disabled title="接入真实数据源后开放">下载 CSV</button><button className="btn btn-ghost" disabled>选项</button></>} />
          {rows.length === 0 && (
            <div className="pad">
              <Empty main="没有匹配的日志" why="换个关键词，或清空筛选条件"
                action={<button className="btn" onClick={() => { setQ(''); setFacet({}); setIdx('all'); }}>清空筛选</button>} />
            </div>
          )}
          {rows.length > 0 && <Table<LogRow>
            logs
            rowTone={r => (r.level === 'ERROR' ? 'bad' : r.level === 'WARN' ? 'warn' : undefined)}
            rowActions={r => (<>
              <button onClick={() => setSel(r)}>详情</button>
              {r.traceId && <button onClick={() => nav('/trace/' + r.traceId)}>链路</button>}
            </>)}
            cols={[
              { key: 'ts', label: '时间', sortable: true, render: r => <span className="tnum">{ts(r.ts)}</span> },
              { key: 'level', label: '级别', render: r => <span style={{ color: r.level === 'ERROR' ? 'var(--bad)' : r.level === 'WARN' ? '#c47a00' : 'var(--t2)', fontWeight: 700, fontSize: 12 }}>{r.level}</span> },
              { key: 'service', label: '服务' },
              { key: 'body', label: '内容' },
              { key: 'source', label: '来源', render: r => <Pill state="plain">{r.source}</Pill> },
            ]}
            rows={rows}
            onRow={setSel}
          />}
        </div>
      </div>
      {sel && (
        <Drawer title={<span className="row" style={{ gap: 8 }}><Pill state={sel.level === 'ERROR' ? 'bad' : sel.level === 'WARN' ? 'warn' : 'ok'}>{sel.level}</Pill><span className="mono" style={{ fontSize: 12 }}>{tsFull(sel.ts)}</span></span>} onClose={() => setSel(null)}>
          <div className="row" style={{ gap: 6, padding: '10px 16px', flexWrap: 'wrap', borderBottom: '1px solid var(--line)' }}>
            <TagChip k="service" v={sel.service} /><TagChip k="pod" v={sel.pod} /><TagChip k="source" v={sel.source} />
            {sel.traceId ? <TagChip k="trace_id" v={sel.traceId.slice(0, 18)} /> : <Pill state="warn">无链路关联</Pill>}
          </div>
          <div className="pad mono" style={{ fontSize: 12, whiteSpace: 'pre-wrap', borderBottom: '1px solid var(--line)' }}>{sel.body}</div>
          <dl className="kv">
            <dt>时间</dt><dd>{tsFull(sel.ts)}</dd>
            <dt>服务</dt><dd>{sel.service}</dd>
            <dt>Pod</dt><dd>{sel.pod}</dd>
            <dt>来源</dt><dd>{sel.source === 'doris' ? 'Doris' : 'Elasticsearch'}</dd>
          </dl>
          {sel.traceId && <div className="pad"><Card title="关联链路"><button className="btn btn-primary" onClick={() => { setSel(null); nav('/trace/' + sel.traceId); }}>打开链路 →</button></Card></div>}
        </Drawer>
      )}
    </PageWrap>
  );
}
