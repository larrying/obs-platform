// 容器列表：dense 表格（docs/design-system.md §2 的紧凑档：28px 行高、12px 数字列、等宽数字）。
//
// 一行 = 接口 rows[] 的一项，列顺序对齐 Datadog Containers：
//   容器 / namespace / workload / 节点 / CPU / 内存 / 重启 / 运行时长 / 状态。
// 表头点一次排序（只改展示顺序，不改行数与合计口径）。
// 接口没给的数值列渲染「—」：0 会被读成真实用量。
// DOM 契约：容器 = containers-table，行 = containers-row-<name>。
import { useMemo, useState } from 'react';
import { Pill } from '../../ui';
import { fmtBytes, fmtCount, fmtCores, fmtUptime } from './format';
import { rowKey, statusHealth, type ContainerRow } from './model';

type SortKey = 'name' | 'cpu_cores' | 'mem_bytes' | 'restarts' | 'uptime_s';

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

  const head = (key: SortKey, label: string, right = false) => {
    const on = sort?.key === key;
    return (
      <th
        className={'sg-th' + (right ? ' num sg-num' : '') + ' sortable'}
        aria-sort={on ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : undefined}
        onClick={() => setSort(s => (s && s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }))}
      >
        {label}
        <span className="sort-ind">{on ? (sort!.dir === 'asc' ? '↑' : '↓') : '⇅'}</span>
      </th>
    );
  };

  return (
    <div className="tbl-wrap" data-testid="containers-table">
      <table className="tbl dense sg-table">
        <thead>
          <tr>
            {head('name', '容器')}
            <th className="sg-th">namespace</th>
            <th className="sg-th">workload</th>
            <th className="sg-th">节点</th>
            {head('cpu_cores', 'CPU（核）', true)}
            {head('mem_bytes', '内存', true)}
            {head('restarts', '重启', true)}
            {head('uptime_s', '运行时长', true)}
            <th className="sg-th">状态</th>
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
                <td className="sg-td"><span className="mono">{row.name}</span></td>
                <td className="sg-td"><span className="mono dim">{row.namespace || '—'}</span></td>
                <td className="sg-td"><span className="mono dim">{row.workload || '—'}</span></td>
                <td className="sg-td">
                  {row.node
                    ? <a className="mono" onClick={e => { e.stopPropagation(); onOpenHost(row.node); }}>{row.node}</a>
                    : <span className="dim">—</span>}
                </td>
                <td className="sg-td num sg-num tnum">{fmtCores(row.cpu_cores)}</td>
                <td className="sg-td num sg-num tnum">{fmtBytes(row.mem_bytes)}</td>
                <td className="sg-td num sg-num tnum" style={row.restarts ? { color: 'var(--warn)' } : undefined}>{fmtCount(row.restarts)}</td>
                <td className="sg-td num sg-num tnum dim">{fmtUptime(row.uptime_s)}</td>
                <td className="sg-td"><Pill state={PILL[health]}>{row.status || 'unknown'}</Pill></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
