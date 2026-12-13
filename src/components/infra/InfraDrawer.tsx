// 资源详情抽屉（P3）：点行 → 右侧抽屉，不跳页，Esc 关闭，URL 带 ?activeId=。
//
// 数据来源分两种，都只说接口真给的东西：
//   - 主机：GET /api/v1/infra/hosts/{name} 给 labels + last_seen_ms + series{cpu,mem,disk,net_in}
//     → 概览指标图 + 属性表；
//   - 数据库 / 中间件：契约里没有逐实例时序端点，只有清单行。因此抽屉里展示清单行的当前值
//     与标签，**不画曲线**——拿单点值编一条曲线就是造假。
import { useEffect, useState } from 'react';
import { Card, Chart, Empty, ErrorState, Pill, SkeletonRows, nf } from '../../ui';
import { INFRA_PATH, type InfraKind, type InfraRange, type InfraRow } from './infraApi';
import {
  KIND_LABEL,
  fmtCount,
  fmtLag,
  fmtMs,
  fmtPct,
  lastSeenText,
  lastSeenTitle,
  rowHealth,
  type Health,
} from './format';
import { useInfraHostDetail } from './useInfra';

/** 抽屉几何（docs/product/ui-review.md R6）：头部 44px、内容 padding 12。 */
const HEAD_H = 44;
const BODY_PAD = 12;

/**
 * 图表区在视口 ≥1440 时排两列：640 宽的抽屉里两列各 ~300，再窄就只能单列，
 * 否则每张图不到 300px、刻度文字互相压住。用 matchMedia 而不是 CSS 媒体查询是因为
 * 样式类都在 sig.css / styles.css（本车道没有修改权），布局只能写在组件里。
 */
function useWideViewport(minWidth = 1440): boolean {
  const query = `(min-width: ${minWidth}px)`;
  const [wide, setWide] = useState(() => (typeof window === 'undefined' ? false : window.matchMedia(query).matches));
  useEffect(() => {
    const mq = window.matchMedia(query);
    const sync = () => setWide(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, [query]);
  return wide;
}

/** 主机时序的图表标题与单位：只画契约里定义的四个键（后端 HostSeries 就这四个），顺序也固定。 */
const SERIES_META: Record<string, { label: string; unit: string }> = {
  cpu: { label: 'CPU', unit: '%' },
  mem: { label: '内存', unit: '%' },
  disk: { label: '磁盘', unit: '%' },
  // 后端 net_in 是 rate(bytes_total) = 字节/秒，不是 bit/s
  net_in: { label: '入网流量', unit: 'B/s' },
};

function seriesValueText(key: string, v: number): string {
  const unit = SERIES_META[key]?.unit ?? '';
  if (unit === '%') return `${v.toFixed(1)}%`;
  return `${nf(v)} ${unit}`.trim();
}

export interface InfraDrawerProps {
  kind: InfraKind;
  name: string;
  /** 清单里的这一行；深链到当前列表之外（被搜索过滤/列表失败）时为 null。 */
  row: InfraRow | null;
  range: InfraRange;
  /** 时间窗的人读文案（"过去 6 小时"），用于图表副标题；区间本身用 range。 */
  winText: string;
  onClose: () => void;
  onOpenLogs: () => void;
  onOpenTraces: () => void;
}

export function InfraDrawer({ kind, name, row, range, winText, onClose, onOpenLogs, onOpenTraces }: InfraDrawerProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const label = KIND_LABEL[kind];
  const health = row ? rowHealth(row) : 'nodata';
  return (
    <>
      <div className="drawer-mask" onClick={onClose} />
      <aside className="drawer" data-testid="infra-detail" style={{ width: 640 }} aria-label={`${label}详情 ${name}`}>
        <div className="drawer-head" style={{ height: HEAD_H, flex: `0 0 ${HEAD_H}px`, padding: '0 12px' }}>
          <span className="mono" style={{ fontWeight: 600, fontSize: 14, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
          <Pill state={health}>{row?.status || '—'}</Pill>
          <span className="spacer" />
          <button className="btn btn-ghost" data-testid="infra-close" onClick={onClose} title="关闭（Esc）">✕</button>
        </div>
        <div className="drawer-body">
          <div style={{ padding: BODY_PAD }}>
            {kind === 'host' ? (
              <HostBody name={name} range={range} winText={winText} />
            ) : row ? (
              <InstanceBody kind={kind} row={row} />
            ) : (
              <Empty
                main="当前列表里没有这个实例"
                why="它可能被搜索条件过滤掉了，或者清单接口这次没返回它；关掉抽屉后清空搜索或刷新列表再看。"
                action={<button className="btn btn-primary" onClick={onClose}>关闭抽屉</button>}
              />
            )}

            <div className="row" style={{ gap: 8, marginTop: BODY_PAD, flexWrap: 'wrap' }}>
              <button className="btn" onClick={onOpenLogs} title={`打开日志页，按「${name}」全文搜索`}>
                {kind === 'host' ? '看该主机日志' : '看该实例日志'}
              </button>
              <button className="btn" onClick={onOpenTraces} title={`打开链路页，按「${name}」全文搜索（链路过滤不支持 host 字段）`}>
                看相关链路
              </button>
            </div>
            <div className="dim" style={{ fontSize: 11.5, marginTop: 8 }}>
              数据来自公司已有的 Prometheus 协议采集（本平台只查询、不接入）；Esc 关闭抽屉。
            </div>
          </div>
        </div>
      </aside>
    </>
  );
}

/** 主机抽屉：概览指标图（接口返回哪几条就画哪几条）+ 标签与最后上报。 */
function HostBody({ name, range, winText }: { name: string; range: InfraRange; winText: string }) {
  const detail = useInfraHostDetail(name, range);
  const d = detail.data;
  const twoCol = useWideViewport();

  if (detail.error) {
    return (
      <div data-testid="infra-detail-error" role="alert" style={{ marginBottom: 8 }}>
        <ErrorState
          msg={`${detail.error.status ? `HTTP ${detail.error.status} · ` : ''}${detail.error.message}`}
          hint={detail.error.status === 503 ? '数据源未配置：后端没有指向 Prometheus 地址（PROM_URL），配好后重试。' : '主机时序查询失败；重试不会影响列表数据。'}
          onRetry={detail.retry}
        />
      </div>
    );
  }
  if (!d) {
    return detail.slow ? <SkeletonRows n={3} /> : <div className="dim" style={{ fontSize: 12 }}>正在查询 {name} 的时序…</div>;
  }

  const known = Object.keys(SERIES_META).filter(k => d.series[k]?.length);
  // 契约之外多出来的序列键（后端将来加了 net_out 等）也照原样画，标签用键名。
  const extra = Object.keys(d.series).filter(k => !(k in SERIES_META) && d.series[k].length).sort();
  const keys = [...known, ...extra];

  return (
    <>
      {keys.length === 0 ? (
        <Empty
          main="接口没有返回这台主机的时序"
          why={`${name} 在这段时间窗内没有 cpu/mem/disk/net_in 的点：可能刚接入还没抓到第一批样本，或 exporter 已停止上报。`}
          action={<button className="btn" onClick={detail.retry}>重新查询</button>}
        />
      ) : (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: twoCol ? '1fr 1fr' : '1fr',
            gap: 8,
            marginBottom: 10,
          }}
        >
          {keys.map(key => {
            const points = d.series[key];
            const last = points[points.length - 1];
            return (
              <Card key={key} title={`${SERIES_META[key]?.label ?? key}${SERIES_META[key] ? `（${SERIES_META[key].unit}）` : ''}`}
                sub={`${winText} · 末点 ${seriesValueText(key, last.v)}`}>
                <Chart height={170} range={{ from: range.from, to: range.to }}
                  series={[{ name: SERIES_META[key]?.label ?? key, points: points.map(p => ({ ts: p.ts, value: p.v })) }]} />
              </Card>
            );
          })}
        </div>
      )}
      <Card title="主机属性" sub="labels 与最后上报时间来自主机详情接口">
        <dl className="kv" style={{ padding: 0 }}>
          <div style={{ display: 'contents' }}><dt>最后上报</dt><dd title={lastSeenTitle(d.last_seen_ms)}>{lastSeenText(d.last_seen_ms)}</dd></div>
          {Object.keys(d.labels).length === 0 ? (
            <div style={{ display: 'contents' }}><dt>labels</dt><dd className="dim">数据源没有返回标签</dd></div>
          ) : (
            Object.entries(d.labels).map(([k, v]) => (
              <div key={k} style={{ display: 'contents' }}><dt className="mono">{k}</dt><dd className="mono">{v}</dd></div>
            ))
          )}
        </dl>
      </Card>
    </>
  );
}

/** 数据库 / 中间件抽屉：清单行的当前值 + 标签；没有时序端点，所以不画图。 */
function InstanceBody({ kind, row }: { kind: InfraKind; row: InfraRow }) {
  const label = KIND_LABEL[kind];
  const labelEntries = Object.entries(row.labels);
  return (
    <>
      <Card title={`${label}当前值`} sub={`与表格同一份数字（GET /api/v1/infra/${INFRA_PATH[kind]}）`}>
        <dl className="kv" style={{ padding: 0 }}>
          <div style={{ display: 'contents' }}><dt>状态</dt><dd>{row.status || '—'}</dd></div>
          <div style={{ display: 'contents' }}><dt>引擎</dt><dd className="mono">{row.engine || '—'}</dd></div>
          <div style={{ display: 'contents' }}><dt>QPS</dt><dd className="num">{fmtCount(row.qps)}</dd></div>
          <div style={{ display: 'contents' }}><dt>连接数</dt><dd className="num">{fmtCount(row.conns)}</dd></div>
          <div style={{ display: 'contents' }}><dt>延迟 P95</dt><dd className="num">{fmtMs(row.latency_p95_ms)}</dd></div>
          <div style={{ display: 'contents' }}><dt>命中率</dt><dd className="num">{fmtPct(row.hit_rate_pct)}</dd></div>
          <div style={{ display: 'contents' }}><dt>复制延迟</dt><dd className="num">{fmtLag(row.lag)}</dd></div>
          <div style={{ display: 'contents' }}><dt>健康度</dt><dd>{healthText(rowHealth(row))}</dd></div>
        </dl>
      </Card>
      <Card title="标签" sub={labelEntries.length ? `${labelEntries.length} 个` : '接口没有返回标签'}>
        {labelEntries.length === 0 ? (
          <div className="dim" style={{ fontSize: 12 }}>数据源没有为这个实例返回 labels。</div>
        ) : (
          <dl className="kv" style={{ padding: 0 }}>
            {labelEntries.map(([k, v]) => (
              <div key={k} style={{ display: 'contents' }}><dt className="mono">{k}</dt><dd className="mono">{v}</dd></div>
            ))}
          </dl>
        )}
      </Card>
      <div className="dim" style={{ fontSize: 11.5, marginTop: 8 }}>
        没有时序图：后端契约里只有 /api/v1/infra/hosts/&#123;name&#125; 提供 series，{label}逐实例时序端点还没有上线；
        这里不拿单个当前值伪造一条曲线。
      </div>
    </>
  );
}

function healthText(h: Health): string {
  switch (h) {
    case 'ok':
      return '正常';
    case 'warn':
      return '告警';
    case 'bad':
      return '故障';
    default:
      return '无数据';
  }
}
