// 透视矩阵：行 = namespace、列 = 宿主节点，格子 = 该组合的容器数与 cpu/mem 合计。
//
// 口径（主线可手算复算，纯函数在 model.ts 的 pivotContainers / sumOf）：
//   cell.count      = 该 namespace × 该 node 的行数（含接口没给指标的行）
//   cell.cpuCores   = Σ rows[i].cpu_cores（单位：核，只累加有值的行；cpuUsed 是参与行数）
//   cell.memBytes   = Σ rows[i].mem_bytes（单位：字节，同上）
//   行尾合计        = 该 namespace 全部容器的合计（Σ 整行，不只是有数据的格子）
// 格子里一个容器都没有 CPU 指标时显示「—」，不显示 0 核。
// 数字全部来自 /api/v1/infra/containers 当前返回的行；筛选（搜索/下拉）会一起改变统计范围。
//
// 版式（docs/product/ui-review.md R6）：这块不再是大卡片里的说明文，而是一个 ≤260px 的紧凑区块：
// 表头 24、行 24、table-layout: fixed（列不被内容拉散）；口径说明放在区块的 title 里，
// 不再用「标题 + 副标题 + 表头」三段重复。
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

/** 紧凑格子几何：表头 24、行 24、左右 6px；固定布局下截断而不是溢出到隔壁列。 */
const HEAD = { height: 24, padding: '0 6px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const;
const CELL = { height: 24, padding: '0 6px', overflow: 'hidden' } as const;

/** 口径说明：原来写在表格下面（标题 + 副标题 + 表头之外第三段重复），现在只做容器 title。 */
const PIVOT_NOTE =
  '格子 = 该 namespace × 节点的容器数与 cpu/mem 合计（Σ 当前筛选后的行）；点格子筛选容器列表，再点一次取消。'
  + ' 合计只累加接口给了数值的容器（缺指标的格子显示 —）。颜色深浅只表示格子容器数占比（格子容器 ÷ 单格最多容器数）。';

export function ContainerPivot({ pivot, pick, onPick }: Props) {
  // 热力只用来「一眼看出哪块容器多」：按格子容器数占比调透明度，不改变任何数值。
  const maxCount = Math.max(1, ...pivot.rows.flatMap(r => r.cells.map(c => c.count)));
  return (
    <div data-testid="containers-pivot" title={PIVOT_NOTE}>
      <table className="tbl dense" style={{ tableLayout: 'fixed' }}>
        <thead>
          <tr>
            <th style={{ ...HEAD, width: '16%' }}>namespace</th>
            {pivot.nodes.map(node => <th key={node} className="num" style={HEAD}>{node}</th>)}
            <th className="num" style={HEAD}>容器数</th>
            <th className="num" style={HEAD}>CPU 合计（核）</th>
            <th className="num" style={HEAD}>内存合计</th>
          </tr>
        </thead>
        <tbody>
          {pivot.rows.map(row => (
            <tr key={row.namespace}>
              <td style={CELL}><span className="mono">{row.namespace || '—'}</span></td>
              {row.cells.map(cell => {
                if (cell.count === 0) {
                  return <td key={cell.node} className="num" style={CELL}><span className="dim">—</span></td>;
                }
                const on = pick?.namespace === cell.namespace && pick?.node === cell.node;
                const cpu = cell.cpuUsed > 0 ? `${fmtCores(cell.cpuCores)} 核` : '—';
                const mem = cell.memUsed > 0 ? fmtBytes(cell.memBytes) : '—';
                return (
                  <td key={cell.node} className="num" style={CELL}>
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
                        padding: '1px 4px',
                        borderRadius: 3,
                        cursor: 'pointer',
                        textAlign: 'right',
                        border: on ? '2px solid var(--brand)' : '1px solid var(--line-2)',
                        background: `color-mix(in srgb, var(--brand) ${8 + Math.round((cell.count / maxCount) * 22)}%, var(--surface))`,
                      }}
                    >
                      <b className="tnum" style={{ fontSize: 11.5 }}>{cpu}</b>
                      <span className="dim tnum" style={{ fontSize: 10.5, marginLeft: 4 }}>{mem}</span>
                      <span className="dim tnum" style={{ fontSize: 10.5, marginLeft: 4 }}>{cell.count} 个</span>
                    </button>
                  </td>
                );
              })}
              <td className="num tnum" style={CELL}>{row.count}</td>
              <td className="num tnum" style={CELL}>{row.cpuUsed > 0 ? fmtCores(row.cpuCores) : '—'}</td>
              <td className="num tnum" style={CELL}>{row.memUsed > 0 ? fmtBytes(row.memBytes) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
