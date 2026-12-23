import { errText, useUrlState } from '../hooks';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { agentApi, type AMap, type AMapEdge, type AMapNode } from '../data/agentApi';
import { Card, Empty, ErrorState, ms, nf, PageWrap, pct, Pill, SkeletonRows, Table, TitleRow, winMs } from '../ui';
import { ServiceMapGraph } from '../components/topology/ServiceMapGraph';
import { NodeDetailPanel } from '../components/topology/NodeDetailPanel';
import { TopoToolbar } from '../components/topology/TopoToolbar';
import { KIND_LABEL, toneOf } from '../components/topology/geometry';

// 版式：标题 → 收窄工具条（40）→ 画布 + 右侧详情 → 节点明细表。
// 服务地图对齐 SigNoz：节点看 RED、边看「调用量 / 错误率 / 延迟」，选中即可下钻到上下游。
const edgeKey = (e: AMapEdge) => e.from + '>' + e.to;

export default function ApmServiceMapPage() {
  const nav = useNavigate();
  const [sp] = useSearchParams();
  // 命名空间作用域的唯一真源是顶栏（写进 ?namespace=）；页面只读，不重复给选择器
  const namespace = sp.get('namespace') ?? '';
  const [u, setU] = useUrlState({
    win: '6h', q: '', minReq: '10', errors: '', self: '', node: '', edge: '',
  });
  const win = u.win;
  const setWin = (v: string) => setU({ win: v });

  const [map, setMap] = useState<AMap | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.serviceMap(win)
      .then(m => { if (alive) { setMap(m); setErr(''); } })
      .catch(e => alive && setErr(errText(e)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win, tick]);

  // 收窄：搜索 / 只看有错误的 / 流量门槛 / 自检流量 + 选中态都进 URL（可分享/刷新还原）
  const q = u.q;
  const minReq = Math.max(0, Number(u.minReq) || 0);
  const errorsOnly = u.errors === '1';
  const showSelfTest = u.self === '1';
  const selNode = u.node || null;
  const selEdgeKey = u.edge || null;
  const setQ = (v: string) => setU({ q: v });
  const setMinReq = (v: number) => setU({ minReq: String(v) });
  const setErrorsOnly = (v: boolean) => setU({ errors: v ? '1' : '' });
  const setShowSelfTest = (v: boolean) => setU({ self: v ? '1' : '' });
  const setSelNode = (v: string | null) => setU({ node: v ?? '', edge: '' });
  const setSelEdgeKey = (v: string | null) => setU({ edge: v ?? '' });

  const allNodes = map?.nodes ?? [];
  const allEdges = map?.edges ?? [];
  const allById = useMemo(() => new Map(allNodes.map(n => [n.id, n])), [allNodes]);
  const kw = q.trim().toLowerCase();
  const hit = (n: AMapNode) => !kw || n.name.toLowerCase().includes(kw);
  // 自检流量（selftest-*）会把地图撑成面条，默认藏起来；搜索时不受流量门槛限制，
  // 否则「搜一个低频服务搜不到」比「图上多几条边」更让人困惑。
  const nodes = allNodes.filter(n =>
    (showSelfTest || !/^selftest-/.test(n.name))
    && hit(n)
    && (!!kw || n.requests >= minReq)
    && (!errorsOnly || n.error_rate > 0));
  const visible = new Set(nodes.map(n => n.id));
  const edges = allEdges.filter(e => visible.has(e.from) && visible.has(e.to));
  const selEdgeIdx = selEdgeKey ? edges.findIndex(e => edgeKey(e) === selEdgeKey) : -1;
  const selNodeObj = selNode ? allById.get(selNode) : undefined;
  // 窗口长度用后端返回的 from_ms/to_ms，和数字同源（不拿 ?win= 猜）
  const windowMs = map ? Math.max(1, map.to_ms - map.from_ms) : winMs(win);
  const filtered = !!(kw || errorsOnly || minReq !== 10 || showSelfTest);
  const resetFilters = () => setU({ q: '', minReq: '10', errors: '', self: '', node: '', edge: '' });

  const openTraces = (query: string) =>
    nav('/apm/traces?win=' + encodeURIComponent(win) + '&filter=' + encodeURIComponent(query));

  const body = () => {
    if (err) {
      return <Card title="服务地图"><ErrorState msg={err} hint="服务地图接口 /api/v1/apm/service-map/query 失败时不会用空图伪装" onRetry={() => setTick(t => t + 1)} /></Card>;
    }
    if (loading) return <Card title="服务地图"><SkeletonRows n={6} /></Card>;
    if (allNodes.length === 0) {
      return (
        <Card title="服务地图">
          <Empty
            main="当前窗口没有调用关系"
            why="服务之间出现跨服务调用（或模型 / 工具调用）后会自动生成；也可以换个更大的时间窗口"
            action={(
              <div className="row" style={{ gap: 8, paddingTop: 8 }}>
                <button className="btn" onClick={() => setWin('24h')}>换成 24 小时</button>
                <button className="btn" onClick={() => openTraces('status:error')}>看这个窗口的错误链路</button>
              </div>
            )}
          />
        </Card>
      );
    }
    if (nodes.length === 0) {
      return (
        <Card title="服务地图">
          <Empty
            main="当前筛选没有匹配的节点"
            why={`${allNodes.length} 个节点被搜索 / 只看有错误的 / 流量门槛挡住了`}
            action={<button className="btn" onClick={resetFilters}>清除筛选</button>}
          />
        </Card>
      );
    }
    return (
      <>
        <Card title="调用关系" sub={map?.note ?? ''}>
          {map?.degraded ? (
            <div data-testid="service-map-degraded" className="banner-warn" style={{ marginBottom: 8, fontSize: 12 }}>
              服务地图降级：dependency rollup 当前没有覆盖该窗口，边来自回退扫描；数值与 rollup 可能不一致。
            </div>
          ) : null}
          <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <ServiceMapGraph
                nodes={nodes}
                edges={edges}
                windowMs={windowMs}
                selectedNode={selNode}
                selectedEdge={selEdgeIdx >= 0 ? selEdgeIdx : null}
                onSelectNode={id => setSelNode(selNode === id ? null : id)}
                onSelectEdge={i => setSelEdgeKey(i == null ? null : edgeKey(edges[i]))}
                onOpenTraces={openTraces}
              />
            </div>
            {selNodeObj && (
              <NodeDetailPanel
                node={selNodeObj}
                upstream={allEdges.filter(e => e.to === selNodeObj.id)}
                downstream={allEdges.filter(e => e.from === selNodeObj.id)}
                byId={allById}
                windowMs={windowMs}
                onClose={() => setSelNode(null)}
                onSelectNode={id => { setSelNode(id); setSelEdgeKey(null); }}
                onOpenService={name => nav('/apm/services/' + encodeURIComponent(name))}
                onOpenTraces={openTraces}
              />
            )}
          </div>
        </Card>
        <div style={{ height: 10 }} />
        <Card title="节点明细" sub="按请求量排序">
          <Table dense
            rowTone={r => toneOf(Number(r.error_rate))}
            cols={[
              { key: 'name', label: '节点', render: r => String(r.name) },
              { key: 'kind', label: '类型', render: r => <Pill state="plain">{KIND_LABEL[String(r.kind)] ?? String(r.kind)}</Pill> },
              { key: 'requests', label: '请求', right: true, sortable: true, render: r => nf(Number(r.requests)) },
              { key: 'error_rate', label: '错误率', right: true, sortable: true, render: r => pct(Number(r.error_rate)) },
              { key: 'p95_ms', label: 'p95', right: true, sortable: true, render: r => ms(Number(r.p95_ms)) },
              { key: 'downstream', label: '下游', right: true },
            ]}
            onRow={r => {
              const id = String((r as { id: string }).id);
              setSelNode(selNode === id ? null : id);
            }}
            rows={nodes as unknown as Record<string, unknown>[]} />
        </Card>
      </>
    );
  };

  return (
    <PageWrap>
      <TitleRow
        title="服务地图"
        actions={<span className="dim" style={{ fontSize: 12 }}>{nodes.length} 个节点 · {edges.length} 条调用</span>}
      />
      <TopoToolbar
        q={q} onQ={setQ}
        minReq={minReq} onMinReq={setMinReq}
        errorsOnly={errorsOnly} onErrorsOnly={setErrorsOnly}
        showSelfTest={showSelfTest} onShowSelfTest={setShowSelfTest}
        namespace={namespace}
        shown={nodes.length} total={allNodes.length} edges={edges.length}
        filtered={filtered} onResetFilters={resetFilters}
      />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {body()}
      </div>
    </PageWrap>
  );
}
