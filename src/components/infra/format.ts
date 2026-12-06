// 基础设施页的数字显示与健康判定：纯函数，清单表格与详情抽屉共用同一套口径。
//
// 两条规矩：
// 1) 接口没给的列显示「—」，不显示 0 —— 0 会被读成真实值（0 连接数 ≠ 没有采集到）；
// 2) 一行只有一个颜色：状态词与指标阈值里取最差的那个，避免同一行出现「绿状态 + 红指标」。
import { ms, nf, tsFull } from '../../ui';
import type { InfraKind, InfraRow } from './infraApi';

/** 三个资源类型的中文名：页头、抽屉标题、空态文案共用一份。 */
export const KIND_LABEL: Record<InfraKind, string> = { host: '主机', db: '数据库', middleware: '中间件' };

export type Health = 'ok' | 'warn' | 'bad' | 'nodata';

/** 阈值集中在这里：页面文案与行颜色都用同一组数，改一处即可。 */
const HEALTH_THRESHOLDS = {
  /** CPU / 内存 / 磁盘使用率（%）。 */
  pctWarn: 85,
  pctBad: 95,
  /** P95 延迟（ms）。 */
  latencyWarnMs: 500,
  latencyBadMs: 2000,
  /** 主从复制延迟（s）。 */
  lagWarnS: 60,
  lagBadS: 300,
  /** 缓存命中率（%）：越低越差。 */
  hitRateWarnPct: 90,
  hitRateBadPct: 80,
} as const;

const STATUS_OK = new Set(['up', 'ok', 'healthy', 'running', 'ready', 'active']);
const STATUS_BAD = new Set(['down', 'error', 'failed', 'fail', 'unhealthy', 'crash', 'stopped', 'offline', 'noreach']);

const RANK: Record<Health, number> = { nodata: 0, ok: 1, warn: 2, bad: 3 };

function worse(a: Health, b: Health | null): Health {
  if (b === null) return a;
  return RANK[b] > RANK[a] ? b : a;
}

/**
 * 状态词 → 健康度。只认接口真的会返回的词：
 * 认识的正常/故障词按语义映射，其它词（degraded / pending / …）算「告警」而不是「正常」——
 * 未知状态不能绿灯放行。
 */
export function statusHealth(status: string): Health {
  const s = status.trim().toLowerCase();
  if (!s) return 'nodata';
  if (STATUS_OK.has(s)) return 'ok';
  if (STATUS_BAD.has(s)) return 'bad';
  return 'warn';
}

function pctHealth(v: number | undefined): Health | null {
  if (v === undefined) return null;
  if (v >= HEALTH_THRESHOLDS.pctBad) return 'bad';
  if (v >= HEALTH_THRESHOLDS.pctWarn) return 'warn';
  return 'ok';
}

function lowHealth(v: number | undefined, warn: number, bad: number): Health | null {
  if (v === undefined) return null;
  if (v <= bad) return 'bad';
  if (v <= warn) return 'warn';
  return 'ok';
}

function highHealth(v: number | undefined, warn: number, bad: number): Health | null {
  if (v === undefined) return null;
  if (v >= bad) return 'bad';
  if (v >= warn) return 'warn';
  return 'ok';
}

/** 行健康度 = 状态 + 该行实际有的指标阈值里最差的一个。 */
export function rowHealth(row: InfraRow): Health {
  let h = statusHealth(row.status);
  const checks: (Health | null)[] = [
    pctHealth(row.cpu_pct),
    pctHealth(row.mem_pct),
    pctHealth(row.disk_pct),
    highHealth(row.latency_p95_ms, HEALTH_THRESHOLDS.latencyWarnMs, HEALTH_THRESHOLDS.latencyBadMs),
    highHealth(row.lag, HEALTH_THRESHOLDS.lagWarnS, HEALTH_THRESHOLDS.lagBadS),
    lowHealth(row.hit_rate_pct, HEALTH_THRESHOLDS.hitRateWarnPct, HEALTH_THRESHOLDS.hitRateBadPct),
  ];
  for (const c of checks) h = worse(h, c);
  return h;
}

const DASH = '—';

export function fmtPct(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return DASH;
  return `${v.toFixed(1)}%`;
}

export function fmtCount(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return DASH;
  return nf(v);
}

/**
 * 网络吞吐：后端的 net_* 是**字节/秒**（Prometheus 的 rate(bytes_total) 原值），
 * 所以显示 B/s 而不是 bps —— 单位标错会让人把 1MiB/s 当成 1Mbit/s 读。
 * 用 nf 的量纲（1.2M B/s），不换算单位，方便和 PromQL 里的数对账。
 */
export function fmtRate(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return DASH;
  return `${nf(v)} B/s`;
}

export function fmtMs(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return DASH;
  return ms(v);
}

export function fmtLag(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return DASH;
  return `${v.toFixed(v < 10 ? 2 : 1)}s`;
}

/** 最后上报：相对时间给人看，绝对时间进 title（0 = 接口没给，显示「—」）。 */
export function lastSeenText(ms_: number, now = Date.now()): string {
  if (!ms_) return DASH;
  const diff = Math.max(0, now - ms_);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  return `${Math.floor(hour / 24)} 天前`;
}

export function lastSeenTitle(ms_: number): string {
  return ms_ ? `最后上报于 ${tsFull(ms_)}` : '接口没有返回最后上报时间';
}
