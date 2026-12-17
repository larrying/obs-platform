// 服务地图顶部收窄工具条（高 40）：搜索服务名 / 只看有错误 / 流量门槛 / 自检流量 / 命名空间作用域。
// 时间窗与 env 由顶栏负责（全站唯一入口），这里只读 URL 上的 ?namespace=，不重复给第二个选择器。
import type { ReactNode } from 'react';

export interface TopoToolbarProps {
  q: string;
  onQ: (v: string) => void;
  minReq: number;
  onMinReq: (v: number) => void;
  errorsOnly: boolean;
  onErrorsOnly: (v: boolean) => void;
  showSelfTest: boolean;
  onShowSelfTest: (v: boolean) => void;
  /** URL 上的 ?namespace=（顶栏写入），空串表示未设作用域 */
  namespace: string;
  shown: number;
  total: number;
  edges: number;
  filtered: boolean;
  onResetFilters: () => void;
}

const CELL: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 };

function Chip({ children, title }: { children: ReactNode; title: string }) {
  return (
    <span
      title={title}
      style={{
        ...CELL, height: 22, padding: '0 7px', borderRadius: 11, border: '1px solid var(--line-2)',
        background: 'var(--surface)', color: 'var(--t2)', fontSize: 11.5,
      }}
    >{children}</span>
  );
}

export function TopoToolbar({
  q, onQ, minReq, onMinReq, errorsOnly, onErrorsOnly, showSelfTest, onShowSelfTest,
  namespace, shown, total, edges, filtered, onResetFilters,
}: TopoToolbarProps) {
  return (
    <div
      style={{
        height: 40, display: 'flex', alignItems: 'center', gap: 10, padding: '0 16px',
        borderBottom: '1px solid var(--line)', background: 'var(--surface-2)', fontSize: 12,
      }}
    >
      <input
        data-testid="topo-search"
        className="input"
        style={{ height: 26, flex: '0 1 200px', minWidth: 120, maxWidth: 200 }}
        value={q}
        onChange={e => onQ(e.target.value)}
        placeholder="搜索服务名…"
      />
      <label className="chk">
        <input data-testid="topo-errors-only" type="checkbox" checked={errorsOnly} onChange={e => onErrorsOnly(e.target.checked)} />
        只看有错误的
      </label>
      <span style={{ ...CELL, color: 'var(--t3)' }}>最小流量</span>
      <select className="btn" style={{ height: 26 }} value={minReq} onChange={e => onMinReq(Number(e.target.value))}>
        {[1, 10, 100, 1000].map(n => <option key={n} value={n}>≥ {n} 次</option>)}
      </select>
      <label className="chk">
        <input type="checkbox" checked={showSelfTest} onChange={e => onShowSelfTest(e.target.checked)} />
        含自检流量
      </label>
      <Chip title="命名空间作用是顶栏的事：这里读 URL 的 ?namespace=，与全站一致；env 同样由顶栏下发，页内不再给第二个入口">
        命名空间 {namespace || '全部'}
      </Chip>
      {filtered && (
        <button className="btn btn-ghost" style={{ height: 24, fontSize: 11.5 }} onClick={onResetFilters}>清除筛选</button>
      )}
      <span className="spacer" style={{ flex: 1 }} />
      <span className="dim" style={{ fontSize: 11.5 }}>{shown} / {total} 节点 · {edges} 条边</span>
    </div>
  );
}
