// 容器详情抽屉：点行不跳页，URL ?activeId= 可深链（docs/design-namespace.md §3.3）。
//
// 抽屉里的「指标小图」= 横向条形对比，三条：本容器 / 同 namespace 中位数 / 全体中位数。
// 数值全部由 /api/v1/infra/containers 当前返回的行现算（median 口径见 model.ts：
// 奇数取正中间、偶数取中间两数均值，只统计有该指标的行）。
// 本平台不存指标：不配置 PROM_URL 就拿不到按容器的时间序列，所以这里不画任何曲线——
// 曲线必须等后端提供 per-container series 再接，猜标签名拼 PromQL 会造出假序列。
import { useEffect, type ReactNode } from 'react';
import { Pill } from '../../ui';
import { AskAI } from '../AskAI';
import { fmtBytes, fmtCount, fmtCores, fmtUptime } from './format';
import { medianCompare, rowsNamed, statusHealth, type ContainerRow } from './model';

const PILL = { ok: 'ok', warn: 'warn', bad: 'bad', nodata: 'nodata' } as const;

/**
 * 抽屉外壳：头部 44px（标题 + 关闭）、内容 padding 12（docs/product/ui-review.md R6）。
 * 几何要固定在这里，所以不用 ui.Drawer（它的头部是全局 56px，本车道没有改它的权限）；
 * Esc 关闭 / 点遮罩关闭与 ui.Drawer 一致。
 */
function Shell({ title, width, label, onClose, children }: {
  title: ReactNode;
  width: number;
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <>
      <div className="drawer-mask" onClick={onClose} />
      <aside className="drawer" style={{ width }} aria-label={label}>
        <div className="drawer-head" style={{ height: 44, flex: '0 0 44px', padding: '0 12px' }}>
          <div style={{ fontWeight: 600, fontSize: 14, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {title}
          </div>
          <button className="btn btn-ghost" onClick={onClose} title="关闭（Esc）">✕</button>
        </div>
        <div className="drawer-body">{children}</div>
      </aside>
    </>
  );
}

interface Props {
  /** 要展示的容器；当前窗口里找不到时为 null（深链指向已消失的容器）。 */
  row: ContainerRow | null;
  /** 深链里的容器名（row 为 null 时用来提示）。 */
  requestedName: string;
  /** 当前返回的全部行：中位数的分母（不受表格筛选影响）。 */
  all: ContainerRow[];
  onClose: () => void;
  onOpenHost: (node: string) => void;
  onOpenLogs: (row: ContainerRow) => void;
  onOpenTraces: (row: ContainerRow) => void;
}

export function ContainerDrawer({ row, requestedName, all, onClose, onOpenHost, onOpenLogs, onOpenTraces }: Props) {
  if (!row) {
    return (
      <Shell title={<span className="mono">{requestedName || '容器'}</span>} width={520} label={`容器详情 ${requestedName}`} onClose={onClose}>
        <div style={{ padding: 12, fontSize: 12.5 }}>
          当前时间窗口里没有容器 <span className="mono">{requestedName}</span>。
          它可能已经被删除/重建，或不在这个时间范围与筛选里。
        </div>
      </Shell>
    );
  }

  // 容器名在集群里不唯一（同一 Deployment 的多个 Pod 各有一个同名容器），
  // 抽屉按第一行展示，并把这个事实写出来，避免用户以为「只有一个」。
  const namesakes = rowsNamed(all, row.name).length;
  const cmp = medianCompare(row, all);
  const fmtOf = (metric: 'cpu' | 'mem') => (metric === 'cpu' ? fmtCores : fmtBytes);
  const health = statusHealth(row.status);

  return (
    <Shell
      title={
        <span className="row" style={{ gap: 8 }}>
          <span className="mono">{row.name}</span>
          <Pill state={PILL[health]}>{row.status || 'unknown'}</Pill>
        </span>
      }
      width={560}
      label={`容器详情 ${row.name}`}
      onClose={onClose}
    >
      <dl className="kv" style={{ padding: 12 }}>
        <dt>namespace</dt><dd className="mono">{row.namespace || '—'}</dd>
        <dt>workload</dt><dd className="mono">{row.workload || '—'}</dd>
        <dt>节点</dt>
        <dd>{row.node ? <a className="mono" onClick={() => onOpenHost(row.node)}>{row.node}</a> : <span className="dim">—</span>}</dd>
        <dt>状态</dt><dd>{row.status || 'unknown'}</dd>
        <dt>CPU</dt><dd className="tnum">{fmtCores(row.cpu_cores)} 核</dd>
        <dt>内存</dt><dd className="tnum">{fmtBytes(row.mem_bytes)}</dd>
        <dt>重启次数</dt><dd className="tnum">{fmtCount(row.restarts)}</dd>
        <dt>运行时长</dt><dd className="tnum">{fmtUptime(row.uptime_s)}</dd>
      </dl>

      {namesakes > 1 && (
        <div className="dim" style={{ padding: '0 12px 6px', fontSize: 11.5 }}>
          当前窗口有 {namesakes} 个同名容器「{row.name}」（不同 Pod 的容器同名）；这里按第一行展示，可用搜索或透视格子缩小范围。
        </div>
      )}

      <div style={{ padding: '0 12px 4px' }}>
        <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8 }}>指标对比（本窗口行数据）</div>
        {cmp.map(c => (
          <div key={c.metric} style={{ marginBottom: 12 }}>
            <div className="row" style={{ gap: 8, fontSize: 11.5, marginBottom: 4, flexWrap: 'wrap' }}>
              <b style={{ fontSize: 12 }}>{c.metric === 'cpu' ? 'CPU' : '内存'}</b>
              <span className="dim">
                本行 {fmtOf(c.metric)(c.self)} · 同 namespace 中位数 {fmtOf(c.metric)(c.namespaceMedian)}（{c.namespaceSamples} 个有值）· 全体中位数 {fmtOf(c.metric)(c.allMedian)}（{c.allSamples} 个有值）
              </span>
            </div>
            {([
              ['self', '本容器', c.self ?? 0, c.self === undefined ? 'var(--line-2)' : 'var(--brand)'],
              ['namespace-median', '同 namespace 中位数', c.namespaceMedian, 'var(--t3)'],
              ['all-median', '全体中位数', c.allMedian, 'var(--t3)'],
            ] as const).map(([kind, label, value, color]) => (
              <div
                key={kind}
                data-testid="container-compare"
                data-metric={c.metric}
                data-kind={kind}
                data-value={value}
                className="row"
                style={{ gap: 8, fontSize: 11.5, marginBottom: 3 }}
              >
                <span className="dim" style={{ width: 132, flex: '0 0 132px' }}>{label}</span>
                <span className="tl-bar">
                  <i style={{ width: `${c.max > 0 ? (value / c.max) * 100 : 0}%`, background: color }} />
                </span>
                <span className="tnum" style={{ width: 78, textAlign: 'right' }}>
                  {kind === 'self' && c.self === undefined ? '—' : fmtOf(c.metric)(value)}
                </span>
              </div>
            ))}
          </div>
        ))}
        <div className="dim" style={{ fontSize: 11 }}>
          条形长度 = 值 ÷ 同一指标下三条中的最大值（CPU 与内存各自比较，不跨指标比）。
          时序趋势需配置 PROM_URL 后由后端提供 per-container series；当前对比基于本窗口行数据。
        </div>
      </div>

      <div style={{ padding: 12 }}>
        <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8 }}>快捷入口</div>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button className="btn" onClick={() => onOpenLogs(row)}>日志</button>
          <button className="btn" onClick={() => onOpenTraces(row)}>链路</button>
          {row.node && <button className="btn" onClick={() => onOpenHost(row.node)}>所在主机 {row.node}</button>}
          <span className="spacer" />
          <AskAI
            label="问这个容器"
            entity={{ kind: '容器', label: row.name, to: '/containers?activeId=' + encodeURIComponent(row.name) }}
            prompt={`容器 ${row.name}（namespace ${row.namespace}，workload ${row.workload}，节点 ${row.node || '未知'}）CPU ${fmtCores(row.cpu_cores)} 核、内存 ${fmtBytes(row.mem_bytes)}、重启 ${fmtCount(row.restarts)} 次、状态 ${row.status || 'unknown'}。有异常吗？该看什么？`}
            facts={{ chips: [row.status || 'unknown', `${fmtCores(row.cpu_cores)} 核 CPU`] }}
          />
        </div>
      </div>
    </Shell>
  );
}
