// 容器列表：dense 表格（docs/design-namespace.md §2 的紧凑档：表头 32、行高 28、数字列、等宽数字）。
//
// 一行 = 接口 rows[] 的一项，列顺序对齐 Datadog Containers：
//   容器 / namespace / workload / 节点 / CPU / 内存 / 重启 / 运行时长 / 状态。
// 列宽用 <colgroup> 百分比固定（table-layout: fixed），内容长短不会把列拉散。
// 表头点一次排序（只改展示顺序，不改行数与合计口径）。
// 接口没给的数值列渲染「—」：0 会被读成真实用量。
// DOM 契约：容器 = containers-table，行 = containers-row-<name>。
import { useMemo, useState } from 'react';
import { Pill } from '../../ui';
import { fmtBytes, fmtCount, fmtCores, fmtUptime } from './format';
import { rowKey, statusHealth, type ContainerRow } from './model';

type SortKey = 'name' | 'cpu_cores' | 'mem_bytes' | 'restarts' | 'uptime_s';

/** R6 的硬指标：表头 32、行 28、单元格 padding 0 8px。 */
const HEAD_H = 32;
const ROW_H = 28;
const CELL_PAD = '0 8px';

/** 固定列宽（百分比，合计 100）：名称/namespace/workload/节点 是主列，其余是次指标。 */
const COLS: { key: string; label: string; w: string; right?: boolean }[] = [
  { key: 'name', label: '容器', w: '20%' },
  { key: 'namespace', label: 'namespace', w: '12%' },
  { key: 'workload', label: 'workload', w: '14%' },
  { key: 'node', label: '节点', w: '12%' },
  { key: 'cpu_cores', label: 'CPU（核）', w: '9%', right: true },
  { key: 'mem_bytes', label: '内存', w: '10%', right: true },
  { key: 'restarts', label: '重启', w: '6%', right: true },
  { key: 'uptime_s', label: '运行时长', w: '9%', right: true },
  { key: 'status', label: '状态', w: '8%' },
];

/** 单元格几何（行内样式，不依赖皮肤层取值）：表头 32 / 行 28 / padding 0 8px。 */
const CELL = { height: ROW_H, lineHeight: `${ROW_H}px`, padding: CELL_PAD } as const;
const HEAD = { height: HEAD_H, padding: CELL_PAD } as const;

/** 列标签与列宽同源于 COLS：表头文案只写一处，不会和宽表/单元格脱节。 */
const colOf = (key: string) => COLS.find(c => c.key === key)!;

interface Props {
  rows: ContainerRow[];
  /** 抽屉打开的那一行（URL ?activeId=），高亮显示。 */
  activeId: string;
  onOpen: (row: ContainerRow) => void;
  onOpenHost: (node: string) => void;
}

const PILL: Record<ReturnType<typeof statusHealth>, 'ok' | 'warn' | 'bad' | 'nodata'> = {
  ok: 'ok',
  warn: 'warn',
  bad: 'bad',
  nodata: 'nodata',
};

export function ContainerTable({ rows, activeId, onOpen, onOpenHost }: Props) {
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' } | null>(null);

  const sorted = useMemo(() => {
    if (!sort) return rows;
    const dir = sort.dir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      if (sort.key === 'name') return a.name.localeCompare(b.name, 'zh-CN') * dir;
      // 没有值（接口没给）的行永远排在最后，不参与比较
      const va = a[sort.key];
      const vb = b[sort.key];
      if (typeof va !== 'number') return typeof vb === 'number' ? 1 : 0;
      if (typeof vb !== 'number') return -1;
      return (va - vb) * dir;
    });
  }, [rows, sort]);

  const head = (key: SortKey) => {
    const on = sort?.key === key;
    return (
      <th
        key={key}
        className={'sg-th' + (colOf(key).right ? ' num sg-num tnum' : '') + ' sortable'}
        style={HEAD}
        aria-sort={on ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : undefined}
        onClick={() => setSort(s => (s && s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }))}
      >
        {colOf(key).label}
        <span className="sort-ind">{on ? (sort!.dir === 'asc' ? '↑' : '↓') : '⇅'}</span>
      </th>
    );
  };
  const plain = (key: string) => (
    <th key={key} className="sg-th" style={HEAD}>{colOf(key).label}</th>
  );

  return (
    <div className="tbl-wrap" data-testid="containers-table">
      <table className="tbl dense sg-table" style={{ tableLayout: 'fixed' }}>
        <colgroup>
          {COLS.map(c => <col key={c.key} style={{ width: c.w }} />)}
        </colgroup>
        <thead>
          <tr>
            {head('name')}
            {plain('namespace')}
            {plain('workload')}
            {plain('node')}
            {head('cpu_cores')}
            {head('mem_bytes')}
            {head('restarts')}
            {head('uptime_s')}
            {plain('status')}
          </tr>
        </thead>
        <tbody>
          {sorted.map((row, i) => {
            const health = statusHealth(row.status);
            return (
              <tr
                key={rowKey(row, i)}
                data-testid={`containers-row-${row.name}`}
                className={
                  'clickable sg-row'
                  + (health === 'bad' ? ' t-bad' : health === 'warn' ? ' t-warn' : '')
                  + (activeId === row.name ? ' active-row on' : '')
                }
                onClick={() => onOpen(row)}
              >
                <td className="sg-td" style={CELL}><span className="mono">{row.name}</span></td>
                <td className="sg-td" style={CELL}><span className="mono dim">{row.namespace || '—'}</span></td>
                <td className="sg-td" style={CELL}><span className="mono dim">{row.workload || '—'}</span></td>
                <td className="sg-td" style={CELL}>
                  {row.node
                    ? <a className="mono" onClick={e => { e.stopPropagation(); onOpenHost(row.node); }}>{row.node}</a>
                    : <span className="dim">—</span>}
                </td>
                <td className="sg-td num sg-num tnum" style={CELL}>{fmtCores(row.cpu_cores)}</td>
                <td className="sg-td num sg-num tnum" style={CELL}>{fmtBytes(row.mem_bytes)}</td>
                <td className="sg-td num sg-num tnum" style={{ ...CELL, ...(row.restarts ? { color: 'var(--warn)' } : {}) }}>{fmtCount(row.restarts)}</td>
                <td className="sg-td num sg-num tnum dim" style={CELL}>{fmtUptime(row.uptime_s)}</td>
                <td className="sg-td" style={CELL}><Pill state={PILL[health]}>{row.status || 'unknown'}</Pill></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
