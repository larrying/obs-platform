// 基础设施清单表：dense 表格（名称 / 健康色 / 核心 3~5 个指标 / 状态）。
//
// 为什么自己写 <table> 而不用 ui.Table：每行要带 data-testid="infra-row-<name>"
// （主线后续按它写测试），ui.Table 不能给 <tr> 附加属性。
//
// 几何按 docs/product/ui-review.md R6 写死在本文件里（行内样式），不依赖皮肤层的取值：
// 表头 32、行 28、单元格 padding 0 8px、数字列等宽右对齐；列宽用 <colgroup> 百分比
// 固定（table-layout: fixed），内容再长也不会把某一列拉宽、把别的列挤扁。
//
// 搜索与排序都在前端：本页一个环境的实例数是个位数到几十个，为它加一个服务端排序参数
// 只会让接口多一种形状；列头的 title 已写明「前端排序、不回源」。
import type { ReactNode } from 'react';
import { Pill } from '../../ui';
import type { InfraKind, InfraRow } from './infraApi';
import { fmtCount, fmtLag, fmtMs, fmtPct, fmtRate, rowHealth, statusHealth } from './format';

export interface InfraSort {
  key: string;
  dir: 'asc' | 'desc';
}

/** 默认按「最该被看的指标」降序：主机看 CPU，数据库/中间件看 QPS。 */
export const DEFAULT_SORT: Record<InfraKind, InfraSort> = {
  host: { key: 'cpu_pct', dir: 'desc' },
  db: { key: 'qps', dir: 'desc' },
  middleware: { key: 'qps', dir: 'desc' },
};

/** 表头 32px、行 28px：R6 的硬指标，也写进下面每个 th/td 的行内样式。 */
const HEAD_H = 32;
const ROW_H = 28;
/** 单元格左右内边距：0 8px（上下由行高吃掉，不再叠 padding）。 */
const CELL_PAD = '0 8px';
/** 数字列的盒模型：行高、line-height 都写死，行高不会被行内 pill 或字体度量撑开。 */
const CELL_ROW = { height: ROW_H, lineHeight: `${ROW_H}px`, padding: CELL_PAD } as const;
const CELL_HEAD = { height: HEAD_H, padding: CELL_PAD } as const;

export interface InfraColumn {
  /** 同时是排序键：直接取行上的同名字段。 */
  key: keyof InfraRow & string;
  label: string;
  right?: boolean;
  /** 固定列宽（占表格宽度的百分比，同类列合计 100）：列宽不随内容跳动。 */
  w: string;
  /** 列口径，写进表头 title。 */
  note: string;
  render: (r: InfraRow) => ReactNode;
}

const mono = (r: InfraRow) => <span className="mono">{r.name}</span>;
const statusPill = (r: InfraRow) => <Pill state={statusHealth(r.status)}>{r.status || '—'}</Pill>;

const NAME_COL: InfraColumn = {
  key: 'name',
  label: '名称',
  w: '20%',
  note: '资源名（Prometheus 的 instance / 主机名）',
  render: mono,
};
const STATUS_COL: InfraColumn = {
  key: 'status',
  label: '状态',
  w: '9%',
  note: '接口原样值：up / down / unknown（未知状态不当成正常）',
  render: statusPill,
};

/** 主机列：名称 / 状态 / 三个使用率 / 两个流量 / 区域，百分比合计 100。 */
const HOST_COLUMNS: InfraColumn[] = [
  NAME_COL,
  STATUS_COL,
  { key: 'cpu_pct', label: 'CPU %', right: true, w: '10%', note: 'node_exporter 的 CPU 使用率', render: r => <span className="num">{fmtPct(r.cpu_pct)}</span> },
  { key: 'mem_pct', label: '内存 %', right: true, w: '10%', note: '内存使用率', render: r => <span className="num">{fmtPct(r.mem_pct)}</span> },
  { key: 'disk_pct', label: '磁盘 %', right: true, w: '10%', note: '根分区使用率', render: r => <span className="num">{fmtPct(r.disk_pct)}</span> },
  { key: 'net_in_bps', label: '入网', right: true, w: '12%', note: '入向流量（字节/秒，后端口径）', render: r => <span className="num">{fmtRate(r.net_in_bps)}</span> },
  { key: 'net_out_bps', label: '出网', right: true, w: '12%', note: '出向流量（字节/秒，后端口径）', render: r => <span className="num">{fmtRate(r.net_out_bps)}</span> },
  { key: 'region', label: '区域', w: '17%', note: '可用区/机房', render: r => <span className="dim">{r.region || '—'}</span> },
];

/** 数据库 / 中间件列：名称 / 状态 / 引擎 / 四个核心指标 / 复制延迟，百分比合计 100。 */
const INSTANCE_COLUMNS: InfraColumn[] = [
  NAME_COL,
  STATUS_COL,
  { key: 'engine', label: '引擎', w: '11%', note: '实例类型：postgres / mysql / redis / kafka …', render: r => <span className="mono">{r.engine || '—'}</span> },
  { key: 'qps', label: 'QPS', right: true, w: '10%', note: '每秒查询数', render: r => <span className="num">{fmtCount(r.qps)}</span> },
  { key: 'conns', label: '连接数', right: true, w: '10%', note: '当前连接数', render: r => <span className="num">{fmtCount(r.conns)}</span> },
  { key: 'latency_p95_ms', label: '延迟 P95', right: true, w: '11%', note: 'P95 响应延迟（毫秒）', render: r => <span className="num">{fmtMs(r.latency_p95_ms)}</span> },
  { key: 'hit_rate_pct', label: '命中率', right: true, w: '10%', note: '缓存命中率（%），部分引擎没有这个指标', render: r => <span className="num">{fmtPct(r.hit_rate_pct)}</span> },
  { key: 'lag', label: '复制延迟', right: true, w: '19%', note: '主从复制延迟（秒），无复制的实例为空', render: r => <span className="num">{fmtLag(r.lag)}</span> },
];

export function infraColumns(kind: InfraKind): InfraColumn[] {
  return kind === 'host' ? HOST_COLUMNS : INSTANCE_COLUMNS;
}

/** 排序取值：数字按数值、字符串按中文序；缺失（undefined/空串/非有限数）一律排最后。 */
function sortValue(r: InfraRow, key: string): number | string | undefined {
  const v = (r as unknown as Record<string, unknown>)[key];
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string') return v.trim() ? v : undefined;
  return undefined;
}

export function sortRows(rows: InfraRow[], sort: InfraSort): InfraRow[] {
  const dir = sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = sortValue(a, sort.key);
    const vb = sortValue(b, sort.key);
    if (va === undefined && vb === undefined) return 0;
    if (va === undefined) return 1;
    if (vb === undefined) return -1;
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
    return String(va).localeCompare(String(vb), 'zh-CN') * dir;
  });
}

/**
 * 搜索范围：名称 / 引擎 / 区域 / 状态 / 标签值（标签里常放 instance、job、cluster）。
 * status 非空时再按状态精确过滤（工具条的状态下拉，取值来自当前返回的行）。
 */
export function filterRows(rows: InfraRow[], q: string, status = ''): InfraRow[] {
  const needle = q.trim().toLowerCase();
  const byStatus = status ? rows.filter(r => (r.status || '') === status) : rows;
  if (!needle) return byStatus;
  return byStatus.filter(r => {
    if (r.name.toLowerCase().includes(needle)) return true;
    if (r.engine && r.engine.toLowerCase().includes(needle)) return true;
    if (r.region && r.region.toLowerCase().includes(needle)) return true;
    if (r.status && r.status.toLowerCase().includes(needle)) return true;
    for (const [k, v] of Object.entries(r.labels)) {
      if (k.toLowerCase().includes(needle) || String(v).toLowerCase().includes(needle)) return true;
    }
    return false;
  });
}

/** 状态下拉的选项：只列当前返回里真的出现过的状态，不写死 up/down。 */
export function statusOptions(rows: InfraRow[]): string[] {
  return [...new Set(rows.map(r => r.status).filter(Boolean))].sort();
}

export function InfraTable({
  kind,
  rows,
  sort,
  onSort,
  activeId,
  onOpen,
}: {
  kind: InfraKind;
  /** 已经过滤 + 排序好的行（搜索/排序状态在页面里，写进 URL）。 */
  rows: InfraRow[];
  sort: InfraSort;
  onSort: (s: InfraSort) => void;
  activeId: string;
  onOpen: (name: string) => void;
}) {
  const cols = infraColumns(kind);
  const sortHint = `前端排序：只对当前 ${rows.length} 行排序，不回源（服务端排序未做）；点一次降序，再点升序`;
  return (
    <div className="tbl-wrap" data-testid="infra-table">
      <table className="tbl dense sg-table" style={{ tableLayout: 'fixed' }}>
        <colgroup>
          {cols.map(c => <col key={c.key} style={{ width: c.w }} />)}
        </colgroup>
        <thead>
          <tr>
            {cols.map(c => {
              const on = sort.key === c.key;
              return (
                <th
                  key={c.key}
                  className={'sg-th' + (c.right ? ' num sg-num tnum' : '') + ' sortable'}
                  style={CELL_HEAD}
                  title={`${c.note}｜${sortHint}`}
                  aria-sort={on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                  onClick={() => onSort({ key: c.key, dir: on && sort.dir === 'desc' ? 'asc' : 'desc' })}
                >
                  {c.label}
                  <span className="sort-ind">{on ? (sort.dir === 'asc' ? '↑' : '↓') : '⇅'}</span>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map(r => {
            const health = rowHealth(r);
            return (
              <tr
                key={r.name}
                data-testid={`infra-row-${r.name}`}
                className={'clickable sg-row' + (health === 'nodata' ? '' : ' t-' + health) + (r.name === activeId ? ' active-row on' : '')}
                onClick={() => onOpen(r.name)}
              >
                {cols.map(c => (
                  <td
                    key={c.key}
                    className={'sg-td' + (c.right ? ' num sg-num tnum' : '')}
                    style={CELL_ROW}
                  >
                    {c.render(r)}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
