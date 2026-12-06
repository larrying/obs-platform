// 透视矩阵：行 = namespace、列 = 宿主节点，格子 = 该组合的容器数与 cpu/mem 合计。
//
// 口径（主线可手算复算，纯函数在 model.ts 的 pivotContainers / sumOf）：
//   cell.count     = 该 namespace × 该 node 的行数（含接口没给指标的行）
//   cell.cpuCores  = Σ rows[i].cpu_cores（单位：核，只累加有值的行；cpuUsed 是参与行数）
//   cell.memBytes  = Σ rows[i].mem_bytes（单位：字节，同上）
//   行尾合计       = 该 namespace 全部容器的合计（Σ 整行，不只是有数据的格子）
// 格子里一个容器都没有 CPU 指标时显示「—」，不显示 0 核。
// 数字全部来自 /api/v1/infra/containers 当前返回的行；筛选（搜索/下拉）会一起改变统计范围。
import { fmtBytes, fmtCores } from './format';
import type { Pivot } from './model';

export interface PivotPick {
  namespace: string;
  node: string;
}

interface Props {
  pivot: Pivot;
  pick: PivotPick | null;
  onPick: (pick: PivotPick | null) => void;
}

export function ContainerPivot({ pivot, pick, onPick }: Props) {
  // 热力只用来「一眼看出哪块容器多」：按格子容器数占比调透明度，不改变任何数值。
  const maxCount = Math.max(1, ...pivot.rows.flatMap(r => r.cells.map(c => c.count)));
  return (
    <div data-testid="containers-pivot">
      <div className="tbl-wrap">
        <table className="tbl dense">
          <thead>
            <tr>
              <th>namespace</th>
              {pivot.nodes.map(node => <th key={node} className="num">{node}</th>)}
              <th className="num">容器数</th>
              <th className="num">CPU 合计（核）</th>
              <th className="num">内存合计</th>
            </tr>
          </thead>
          <tbody>
            {pivot.rows.map(row => (
              <tr key={row.namespace}>
                <td><span className="mono">{row.namespace || '—'}</span></td>
                {row.cells.map(cell => {
                  if (cell.count === 0) {
                    return <td key={cell.node} className="num"><span className="dim">—</span></td>;
                  }
                  const on = pick?.namespace === cell.namespace && pick?.node === cell.node;
                  const cpu = cell.cpuUsed > 0 ? `${fmtCores(cell.cpuCores)} 核` : '—';
                  const mem = cell.memUsed > 0 ? fmtBytes(cell.memBytes) : '—';
                  return (
                    <td key={cell.node} className="num">
                      <button
                        onClick={() => onPick(on ? null : { namespace: cell.namespace, node: cell.node })}
                        title={`${cell.namespace} @ ${cell.node} · ${cell.count} 个容器 · CPU ${cpu} · 内存 ${mem}`
                          + (cell.cpuUsed < cell.count || cell.memUsed < cell.count
                            ? `（${cell.count - Math.min(cell.cpuUsed, cell.memUsed)} 个容器缺指标，未计入合计）`
                            : '')
                          + (on ? '（再点一次取消筛选）' : '（点一下筛选下方列表）')}
                        style={{
                          display: 'block',
                          width: '100%',
                          padding: '2px 6px',
                          borderRadius: 6,
                          cursor: 'pointer',
                          textAlign: 'right',
                          border: on ? '2px solid var(--brand)' : '1px solid var(--line-2)',
                          background: `color-mix(in srgb, var(--brand) ${8 + Math.round((cell.count / maxCount) * 22)}%, var(--surface))`,
                        }}
                      >
                        <b className="tnum" style={{ fontSize: 12 }}>{cpu}</b>
                        <span className="dim tnum" style={{ fontSize: 11, marginLeft: 6 }}>{mem}</span>
                        <span className="dim tnum" style={{ fontSize: 11, marginLeft: 6 }}>{cell.count} 个</span>
                      </button>
                    </td>
                  );
                })}
                <td className="num tnum">{row.count}</td>
                <td className="num tnum">{row.cpuUsed > 0 ? fmtCores(row.cpuCores) : '—'}</td>
                <td className="num tnum">{row.memUsed > 0 ? fmtBytes(row.memBytes) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="dim" style={{ fontSize: 11, marginTop: 6 }}>
        格子 = 该 namespace × 节点的容器数与 cpu/mem 合计（Σ 当前筛选后的行）；点格子筛选下方「容器列表」，再点一次取消。
        合计只累加接口给了数值的容器（缺指标的格子显示 —）。颜色深浅只表示格子容器数占比（格子容器 ÷ 单格最多容器数）。
      </div>
    </div>
  );
}
