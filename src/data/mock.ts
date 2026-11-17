// ============================================================================
// 领域 UI 的临时数据源（日志 / 中间件 / 数据库 / 主机 / 看板）。
// 这些领域的数据接入（Prometheus / Doris / ES）尚未建设，页面先按最终形态
// 做出交互与信息架构；接入 adapter 后把这里换成真实查询即可。
//
// 关键约束：同一页的 KPI 与图表必须来自同一份序列/同一批行，避免"数字对不上"。
// ============================================================================
export interface Pt { ts: number; value: number }
export interface Series { name: string; points: Pt[]; unit?: string }
export interface Row { [k: string]: string | number }

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  // 再加一轮 avalanche，避免只差末字节的 key（i=1,2,3…）输出近似线性、数据成块
  h ^= h >>> 15; h = Math.imul(h, 2246822507);
  h ^= h >>> 13; h = Math.imul(h, 3266489909);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

const WINDOW_MIN: Record<string, number> = { '15m': 15, '1h': 60, '6h': 360, '24h': 1440, '7d': 10080 };

/** 生成一条有昼夜与突发的时间序列：KPI 与图表都从它算出来。 */
export function series(key: string, win: string, base: number, amp: number, cap?: [number, number], unit = ''): Pt[] {
  const lim: [number, number] | undefined = cap ?? (unit === '%' ? [0, 100] : undefined);
  const mins = WINDOW_MIN[win] ?? 60;
  const step = mins <= 60 ? 1 : mins <= 360 ? 5 : 15;
  const end = Math.floor(Date.now() / (step * 60000)) * step * 60000;
  const pts: Pt[] = [];
  for (let t = end - mins * 60000; t <= end; t += step * 60000) {
    const hour = new Date(t).getHours();
    const dayNight = 0.55 + 0.45 * Math.sin(((hour - 3) / 24) * Math.PI * 2);
    const busy = Math.exp(-Math.pow((hour - 14) / 3.2, 2)) * 0.6;      // 下午高峰
    const burstKey = Math.floor(t / (step * 60000));
    // 逐点尖峰（2% 概率 1.6–2.2 倍），不要按 23 点成块抬升——那会看起来像矩形台阶
    const spike = hash(key + 'b' + burstKey);
    const burst = spike > 0.98 ? 1.6 + (spike - 0.98) * 30 : 1;
    const noise = (hash(key + burstKey) - 0.5) * 0.18;
    let v = base * (dayNight + busy) * burst * (1 + noise) + amp * (hash(key + 'n' + burstKey) - 0.5);
    if (lim) v = Math.min(lim[1], Math.max(lim[0], v));
    pts.push({ ts: t, value: Math.max(0, v) });
  }
  return pts;
}
export const avg = (p: Pt[]) => (p.length ? p.reduce((a, b) => a + b.value, 0) / p.length : 0);
export const last = (p: Pt[]) => (p.length ? p[p.length - 1].value : 0);
export const peak = (p: Pt[]) => (p.length ? Math.max(...p.map(x => x.value)) : 0);

export interface DomainSpec {
  id: string; label: string; icon: string;
  kpis: { key: string; label: string; unit: string; base: number; amp: number; bad?: number; cap?: [number, number] }[];
  charts: { key: string; label: string; unit: string; base: number; amp: number; cap?: [number, number] }[];
  rows: Row[];
  cols: { key: string; label: string; right?: boolean }[];
}

export const DOMAINS: Record<string, DomainSpec> = {
  middleware: {
    id: 'middleware', label: '中间件', icon: 'layers',
    kpis: [
      { key: 'kafka_lag', label: 'Kafka 积压', unit: '条', base: 12400, amp: 900, bad: 20000 },
      { key: 'es_reject', label: 'ES 线程池拒绝', unit: '次/min', base: 6, amp: 3, bad: 20 },
      { key: 'nginx_5xx', label: 'Nginx 5xx', unit: '%', base: 0.8, amp: 0.3, bad: 1.5, cap: [0, 100] },
      { key: 'redis_hit', label: 'Redis 命中率', unit: '%', base: 96.2, amp: 1.2, cap: [85, 100] },
    ],
    charts: [
      { key: 'kafka_lag', label: 'Kafka 积压', unit: '条', base: 12400, amp: 900 },
      { key: 'es_reject', label: 'ES 拒绝', unit: '次/min', base: 6, amp: 3 },
      { key: 'nginx_5xx', label: 'Nginx 5xx %', unit: '%', base: 0.8, amp: 0.3, cap: [0, 100] },
    ],
    cols: [{ key: 'name', label: '实例' }, { key: 'role', label: '角色' }, { key: 'qps', label: '吞吐', right: true }, { key: 'p95', label: 'p95', right: true }, { key: 'state', label: '状态' }],
    rows: [
      { name: 'kafka-broker-01', role: 'broker', qps: 8200, p95: '12ms', state: 'ok' },
      { name: 'kafka-broker-02', role: 'broker', qps: 7900, p95: '14ms', state: 'ok' },
      { name: 'es-data-03', role: 'data', qps: 1400, p95: '180ms', state: 'warn' },
      { name: 'nginx-gw-03', role: 'gateway', qps: 2100, p95: '210ms', state: 'warn' },
    ],
  },
  db: {
    id: 'db', label: '数据库', icon: 'db',
    kpis: [
      { key: 'mysql_qps', label: 'MySQL QPS', unit: 'q/s', base: 3200, amp: 260 },
      { key: 'mysql_slow', label: '慢查询', unit: '次/min', base: 37, amp: 9, bad: 50 },
      { key: 'mysql_lag', label: '主从延迟', unit: 's', base: 1.8, amp: 0.6, bad: 3 },
      { key: 'redis_mem', label: 'Redis 内存', unit: '%', base: 68, amp: 4, bad: 80, cap: [0, 100] },
    ],
    charts: [
      { key: 'mysql_qps', label: 'MySQL QPS', unit: 'q/s', base: 3200, amp: 260 },
      { key: 'mysql_slow', label: '慢查询', unit: '次/min', base: 37, amp: 9 },
    ],
    cols: [{ key: 'name', label: '实例' }, { key: 'role', label: '角色' }, { key: 'qps', label: 'QPS', right: true }, { key: 'slow', label: '慢查询', right: true }, { key: 'state', label: '状态' }],
    rows: [
      { name: 'mysql-order-01', role: 'master', qps: 3200, slow: 37, state: 'warn' },
      { name: 'mysql-order-02', role: 'replica', qps: 1180, slow: 4, state: 'ok' },
      { name: 'redis-cache-01', role: 'master', qps: 38000, slow: 0, state: 'ok' },
    ],
  },
  host: {
    id: 'host', label: '主机', icon: 'host',
    kpis: [
      { key: 'cpu', label: 'CPU 使用', unit: '%', base: 41, amp: 6, cap: [0, 100] },
      { key: 'mem', label: '内存使用', unit: '%', base: 63, amp: 5, cap: [0, 100] },
      { key: 'disk', label: '磁盘使用', unit: '%', base: 71, amp: 2, bad: 85, cap: [0, 100] },
      { key: 'load', label: 'Load1', unit: '', base: 2.4, amp: 0.8 },
    ],
    charts: [
      { key: 'cpu', label: 'CPU %', unit: '%', base: 41, amp: 6, cap: [0, 100] },
      { key: 'mem', label: '内存 %', unit: '%', base: 63, amp: 5, cap: [0, 100] },
    ],
    cols: [{ key: 'host', label: '主机' }, { key: 'zone', label: '可用区' }, { key: 'cpu', label: 'CPU %', right: true }, { key: 'mem', label: '内存 %', right: true }, { key: 'state', label: '状态' }],
    rows: [
      { host: 'node-prod-01', zone: 'cn-north-a', cpu: 41, mem: 63, state: 'ok' },
      { host: 'node-prod-02', zone: 'cn-north-a', cpu: 68, mem: 81, state: 'bad' },
      { host: 'node-prod-03', zone: 'cn-north-b', cpu: 22, mem: 44, state: 'ok' },
    ],
  },
};

export interface LogRow { id: string; ts: number; level: 'INFO' | 'WARN' | 'ERROR'; service: string; pod: string; traceId: string; body: string; source: 'doris' | 'es' }

const TPL: [LogRow['level'], string][] = [
  ['INFO', 'handled GET /api/v1/orders in {ms}ms status=200'],
  ['INFO', 'user={u} action=create_order order=o_{n}'],
  ['WARN', 'slow query SELECT orders WHERE user_id=? took {ms}ms'],
  ['WARN', 'connection pool waiting=12 max=100'],
  ['ERROR', 'upstream pay-gateway failed: deadline exceeded after {ms}ms'],
  ['ERROR', 'redis GET user:cache:{n} failed: i/o timeout'],
];

/** 日志：行与直方图同源（直方图=按分钟统计这些行），避免"200 条却有 400 峰值"。 */
export function logs(win: string, n?: number): LogRow[] {
  const mins = WINDOW_MIN[win] ?? 60;
  n = n ?? Math.min(2400, Math.max(40, mins * 3));
  const out: LogRow[] = [];
  for (let i = 0; i < n; i++) {
    const r = hash('log' + win + i);
    const bucket = Math.floor(r * mins);                       // 均匀撒在窗口内
    const ts = Date.now() - bucket * 60000 - Math.floor(hash('s' + i) * 59000);
    const levelPick = hash('lv' + i);
    const level: LogRow['level'] = levelPick > 0.88 ? 'ERROR' : levelPick > 0.66 ? 'WARN' : 'INFO';
    const tpls = TPL.filter(t => t[0] === level);
    const body = tpls[Math.floor(hash('t' + i) * tpls.length)][1]
      .replace('{ms}', String(20 + Math.floor(hash('m' + i) * 900)))
      .replace('{u}', 'u_' + (10000 + Math.floor(hash('u' + i) * 9000)))
      .replace('{n}', String(Math.floor(hash('o' + i) * 1e6)));
    out.push({
      id: 'log-' + i, ts, level,
      service: ['cs-agent', 'dev-assistant', 'sales-copilot'][Math.floor(hash('sv' + i) * 3)],
      pod: 'pod-' + Math.floor(hash('p' + i) * 12),
      traceId: hash('tr' + i) > 0.35 ? Array.from({ length: 32 }, (_, k) => '0123456789abcdef'[Math.floor(hash('x' + i + k) * 16)]).join('') : '',
      body, source: hash('src' + i) > 0.5 ? 'doris' : 'es',
    });
  }
  return out.sort((a, b) => b.ts - a.ts);
}

export function logHistogram(rows: LogRow[]): { ts: number; value: number; errors: number }[] {
  const m = new Map<number, { value: number; errors: number }>();
  for (const r of rows) {
    const k = Math.floor(r.ts / 60000) * 60000;
    const cur = m.get(k) ?? { value: 0, errors: 0 };
    cur.value += 1;
    if (r.level === 'ERROR') cur.errors += 1;
    m.set(k, cur);
  }
  return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([ts, v]) => ({ ts, ...v }));
}
