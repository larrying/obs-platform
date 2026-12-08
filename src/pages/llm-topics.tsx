import { errText, useUrlState } from '../hooks';
// 话题：按「话题 → 子话题」两层的意图树看用户在问什么、哪支最贵最差
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, type APattern } from '../data/agentApi';
import { SemanticFlow } from '../components/SemanticFlow';
import { Card, Drawer, Empty, ErrorState, Kpi, NextSteps, PageWrap, SkeletonRows, Table, TimeRange, TitleRow, ms, nf, pct, usd } from '../ui';


interface Node {
  topic: string;
  count: number; errors: number; cost: number; avgMs: number;
  children: APattern[];
}

export default function Patterns() {
  const nav = useNavigate();
  const [winObj, setWinObj] = useUrlState({ win: '24h' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v });
  const [rows, setRows] = useState<APattern[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [detail, setDetail] = useState<APattern | null>(null);
  const [sortBy, setSortBy] = useState<'count' | 'cost' | 'errors'>('count');

  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.patterns(win).catch(e => { if (alive) setErr(errText(e)); return { patterns: [] }; }).then(r => {
      if (!alive) return;
      setRows(r.patterns ?? []);
      // 默认展开占比最大的三个话题
      const top = [...(r.patterns ?? [])].sort((a, b) => b.count - a.count).slice(0, 3).map(p => p.topic);
      setOpen(new Set(top));
    }).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win]);

  const tree = useMemo<Node[]>(() => {
    const by = new Map<string, Node>();
    for (const p of rows) {
      const t = p.topic || '未分类';
      const n = by.get(t) ?? { topic: t, count: 0, errors: 0, cost: 0, avgMs: 0, children: [] };
      n.count += p.count; n.errors += p.errors; n.cost += p.cost_usd ?? 0;
      n.avgMs = (n.avgMs * (n.children.length) + (p.avg_ms ?? 0)) / (n.children.length + 1);
      n.children.push(p);
      by.set(t, n);
    }
    const cmpNode = (a: Node, b: Node) => (sortBy === 'cost' ? b.cost - a.cost : sortBy === 'errors' ? b.errors - a.errors : b.count - a.count);
    const cmpChild = (a: APattern, b: APattern) => (sortBy === 'cost' ? (b.cost_usd ?? 0) - (a.cost_usd ?? 0) : sortBy === 'errors' ? b.errors - a.errors : b.count - a.count);
    return [...by.values()]
      .map(n => ({ ...n, children: n.children.sort(cmpChild) }))
      .sort(cmpNode);
  }, [rows, sortBy]);

  const total = tree.reduce((a, n) => a + n.count, 0);
  const totalCost = tree.reduce((a, n) => a + n.cost, 0);
  const totalErr = tree.reduce((a, n) => a + n.errors, 0);
  const other = tree.find(n => n.topic === '其他' || n.topic === '未分类');
  const worst = [...tree].sort((a, b) => (a.count ? b.errors / b.count - a.errors / a.count : 0))[0];
  // 成本是小数（$0.01 级）：最小值不能取 1，否则所有柱子都按 1% 宽渲染
  const maxCost = Math.max(...tree.map(n => n.cost), 0.000001);

  return (
    <PageWrap>
      <TitleRow title="话题聚类" actions={<span className="dim" style={{ fontSize: 12 }}>{tree.length} 个话题 · {nf(total)} 个 span</span>} />
      <SemanticFlow current="topics" />
      <div className="kpis">
        <Kpi label="话题数" value={String(tree.length)} foot={`${nf(total)} 个 span`} />
        <Kpi label="未分类占比" value={total ? pct(((other?.count ?? 0) / total) * 100) : '—'} tone={(other?.count ?? 0) / Math.max(1, total) > 0.3 ? 'warn' : 'neutral'} foot="其他 / 未分类 占比越高，分类规则越该补" />
        <Kpi label="失败最多" value={worst?.topic ?? '—'} foot={worst && worst.count ? `${((worst.errors / worst.count) * 100).toFixed(1)}% 失败（${nf(worst.errors)}）` : ''} />
        <Kpi label="话题成本" value={`${usd(totalCost)}`} foot={`${nf(totalErr)} 个失败 span`} />
      </div>
      <div className="queryrow">
        <TimeRange value={win} onChange={setWin} />
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 12 }}>排序</span>
        <div className="seg">
          {([['count', 'span'], ['cost', '成本'], ['errors', '错误']] as const).map(([k, l]) => (
            <button key={k} className={sortBy === k ? 'on' : ''} onClick={() => setSortBy(k)}>{l}</button>
          ))}
        </div>
        <button className="btn btn-ghost" onClick={() => setOpen(new Set(tree.map(n => n.topic)))}>全部展开</button>
        <button className="btn btn-ghost" onClick={() => setOpen(new Set())}>全部折叠</button>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <Card title="意图树" sub="话题 → 子话题 · 点行看样例链路，点父行展开">
          {err ? <ErrorState msg={err} onRetry={() => setWin(win)} /> : loading ? <SkeletonRows n={8} /> : tree.length === 0 ? <Empty main="没有话题" why="当前窗口链路不足" /> : (
            <div className="tree">
              <div className="tree-head">
                <span className="tree-name">话题 / 子话题</span>
                <span className="tree-num">span</span>
                <span className="tree-num">错误</span>
                <span className="tree-num">成本</span>
                <span className="tree-num">占比</span>
                <span className="tree-cost">成本分布</span>
              </div>
              {tree.map(n => {
                const isOpen = open.has(n.topic);
                return (
                  <div key={n.topic}>
                    <div className={'tree-row parent' + (isOpen ? ' open' : '')}
                      onClick={() => {
                        // 只有一个子话题时展开没有意义，直接看详情
                        if (n.children.length <= 1) { setDetail(n.children[0] ?? null); return; }
                        setOpen(s => { const x = new Set(s); x.has(n.topic) ? x.delete(n.topic) : x.add(n.topic); return x; });
                      }}>
                      <span className="tree-name">
                        <span className="tree-caret">{isOpen ? '▾' : '▸'}</span>
                        {n.topic}
                        <span className="dim tree-kids">{n.children.length}</span>
                      </span>
                      <span className="tree-num">{nf(n.count)}</span>
                      <span className="tree-num">{n.errors ? <span style={{ color: 'var(--bad)' }}>{nf(n.errors)}</span> : '0'}</span>
                      <span className="tree-num">${n.cost.toFixed(2)}</span>
                      <span className="tree-num">{pct(total ? (n.count / total) * 100 : 0)}</span>
                      <span className="tree-cost"><i style={{ width: `${(n.cost / maxCost) * 100}%` }} /></span>
                    </div>
                    {isOpen && n.children.length > 1 && n.children.map(c => (
                      <div key={n.topic + (c.subtopic ?? '')} className="tree-row child"
                        onClick={() => setDetail(c)}>
                        <span className="tree-name indent">└ {c.subtopic || '（未细分）'}</span>
                        <span className="tree-num">{nf(c.count)}</span>
                        <span className="tree-num">{c.errors ? <span style={{ color: 'var(--bad)' }}>{nf(c.errors)}</span> : '0'}</span>
                        <span className="tree-num">${(c.cost_usd ?? 0).toFixed(2)}</span>
                        <span className="tree-num">{pct(c.share ?? 0)}</span>
                        <span className="tree-cost"><i style={{ width: `${((c.cost_usd ?? 0) / maxCost) * 100}%`, background: 'var(--primary)' }} /></span>
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      </div>

      {detail && (
        <Drawer title={`${detail.topic} · ${detail.subtopic || '未细分'}`} onClose={() => setDetail(null)}>
          <div className="pad" style={{ paddingTop: 12 }}>
            <div className="kpis" style={{ marginBottom: 10 }}>
              <div className="kpi"><div className="kpi-label">span</div><div className="kpi-value">{nf(detail.count)}</div></div>
              <div className="kpi"><div className="kpi-label">错误</div><div className="kpi-value" style={{ color: detail.errors ? 'var(--bad)' : undefined }}>{nf(detail.errors)}</div></div>
              <div className="kpi"><div className="kpi-label">成本</div><div className="kpi-value">${(detail.cost_usd ?? 0).toFixed(2)}</div></div>
              <div className="kpi"><div className="kpi-label">平均耗时</div><div className="kpi-value">{ms(detail.avg_ms ?? 0)}</div></div>
            </div>
            <Card title="样例链路" sub={`${detail.trace_ids?.length ?? 0} 条，点开下钻`}>
              <Table<{ id: string }> dense
                cols={[{ key: 'id', label: 'trace_id', render: r => (
                  // 可点的东西要看起来可点：原来只是一段 mono 文本，
                  // “点开下钻”全靠猜。加下划线，并保留完整 id 的 title。
                  <a className="link mono" title={r.id} onClick={e => { e.stopPropagation(); nav('/trace/' + r.id + '?type=llm'); }}>{r.id.slice(0, 20)}</a>
                ) }]}
                rows={(detail.trace_ids ?? []).slice(0, 20).map(id => ({ id }))}
                onRow={r => nav('/trace/' + r.id + '?type=llm')} />
            </Card>
            {detail.sample && (
              <>
                <div style={{ height: 10 }} />
                <Card title="样例内容" sub="链路里的用户输入">
                  <div className="mono" style={{ fontSize: 12.5, lineHeight: 1.6 }}>{detail.sample}</div>
                </Card>
              </>
            )}
            <div style={{ height: 10 }} />
            <div className="dim" style={{ fontSize: 11.5, lineHeight: 1.6 }}>
              话题由链路内容分类得到，不是 span 上的字段，因此不能写成 <span className="mono">topic:…</span> 查询；
              要按话题看链路，请从上表点具体的 trace_id。
            </div>
          </div>
        </Drawer>
      )}
        <NextSteps items={[['在链路探索里按话题看', () => nav('/traces')], ['看低分评估', () => nav('/quality?tab=scores')]]} />
    </PageWrap>
  );
}
