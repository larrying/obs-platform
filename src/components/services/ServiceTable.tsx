// 服务列表（/apps）：列与 SigNoz 的 Services 对齐，末尾多一列 LLM 调用/成本（融合体独有）。
// 表格用 dense 档（APM 数据密集页），数字列全部 tabular-nums，健康环与行色条同源。
import { nf, pct, p95Text, Table, usd } from '../../ui';
import { HealthRing } from './HealthRing';
import { lastSeenText, lastSeenTitle } from './format';
import { serviceHealth } from './health';
import type { ServiceRowView } from './serviceRows';

export interface ServiceSort { key: string; dir: 'asc' | 'desc' }

export function ServiceTable({ rows, sort, onSort, onOpen, onOpenDetail, onOpenLlmApps, win }: {
  rows: ServiceRowView[];
  sort: ServiceSort;
  onSort: (s: ServiceSort) => void;
  /** 行点击 = 右侧抽屉（不跳页） */
  onOpen: (r: ServiceRowView) => void;
  /** 服务名 = 详情页（保留深链与中键新开） */
  onOpenDetail: (r: ServiceRowView) => void;
  /** LLM 徽标 = 该服务的 LLM 服务清单 */
  onOpenLlmApps: (r: ServiceRowView) => void;
  win: string;
}) {
  return (
    <Table<ServiceRowView>
      dense
      skin="sg"
      // 固定列宽：SigNoz 的列表列宽不随内容跳动；服务名给足，数字列统一 110/100。
      widths={{ name: 340, health: 90, count: 110, errRate: 110, p95: 100, deps: 90, lastSeen: 110 }}
      rowTone={r => serviceHealth(r.errRate)}
      sort={sort}
      onSort={onSort}
      rows={rows}
      onRow={onOpen}
      cols={[
        {
          key: 'name', label: '服务名', sortable: true, render: r => (
            <span className="row" style={{ gap: 6 }}>
              <a className="sg-link" href={`#/apm/services/${encodeURIComponent(r.name)}`} onClick={e => {
                e.stopPropagation();
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                e.preventDefault();
                onOpenDetail(r);
              }} title="打开服务详情（中键 / ⌘ 点击新标签打开）">{r.name}</a>
              {r.isLlm
                ? <a className="badge-llm" href={`#/llm/apps?service=${encodeURIComponent(r.name)}`} onClick={e => {
                    e.stopPropagation();
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                    e.preventDefault();
                    onOpenLlmApps(r);
                  }} title="看这个服务的 LLM 服务视图（中键 / ⌘ 点击新标签打开）">LLM</a>
                : <span className="pill plain">标准</span>}
            </span>
          ),
        },
        {
          key: 'health', label: '健康', render: r => (
            <HealthRing health={serviceHealth(r.errRate)} title={`错误率 ${pct(r.errRate, 2)} · ${nf(r.errors)} 条失败 / ${nf(r.count)} 请求`} />
          ),
        },
        { key: 'count', label: '请求数', right: true, sortable: true, render: r => nf(r.count) },
        { key: 'errRate', label: '错误率', right: true, sortable: true, render: r => pct(r.errRate, 2) },
        {
          key: 'p95', label: 'P95', right: true, sortable: true,
          render: r => <span title="按明细精确计算（>24h 窗口为直方图估算）">{p95Text(r.p95, win)}</span>,
        },
        {
          key: 'deps', label: '依赖数', right: true, sortable: true,
          render: r => <span className="sg-mono" title={r.peers.length ? '依赖/被依赖：' + r.peers.join('、') : '服务地图里没有与该服务相连的边'}>{r.deps || '—'}</span>,
        },
        {
          key: 'lastSeen', label: '最后出现', sortable: true, render: r => (
            <span className="dim" data-testid="service-last-seen" title={lastSeenTitle(r.lastSeen)}>{lastSeenText(r.lastSeen)}</span>
          ),
        },
        {
          key: 'llmCalls', label: 'LLM 调用/成本', right: true, sortable: true, render: r => (
            r.llmCalls > 0
              ? <span className="sg-mono" title={`${nf(r.llmCalls)} 次模型调用 · ${nf(r.tokens)} Token（成本按模型价目表估算）`}>{nf(r.llmCalls)} · {usd(r.costUsd)}</span>
              : <span className="dim" title="窗口内没有带 model 的 span">—</span>
          ),
        },
      ]}
    />
  );
}
