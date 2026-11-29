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
  // col：该 KPI 对应实例表里的哪一列。KPI = 该列在“适用实例”上的均值，
  // 这样 KPI 与实例表永远对得上（没有 col 的指标不参与聚合）。
  kpis: { key: string; label: string; unit: string; base: number; amp: number; bad?: number; cap?: [number, number]; col?: string; where?: [string, string] }[];
  charts: { key: string; label: string; unit: string; base: number; amp: number; cap?: [number, number]; col?: string; where?: [string, string] }[];
  rows: Row[];
  cols: { key: string; label: string; right?: boolean }[];
}

/**
 * 主机名是全站唯一的资源标识：容器、数据库实例都按 node 归档。
 * 之前主机页叫 node-prod-01、容器页叫 node-1，两套命名导致无法互跳。
 */
export const NODES = ['node-prod-01', 'node-prod-02', 'node-prod-03'];

/** 容器清单：容器页与"主机详情 → 该机上的容器"共用同一份数据。 */
export interface Ctr { name: string; image: string; node: string; cpu: number; mem: number; restarts: number; status: 'running' | 'crash' | 'pending' }
export const CTRS: Ctr[] = [
  { name: 'cs-agent-7d9f', image: 'obs/cs-agent:v1.42', node: 'node-prod-01', cpu: 62, mem: 71, restarts: 0, status: 'running' },
  { name: 'dev-assistant-2b1c', image: 'obs/dev-assistant:v0.9', node: 'node-prod-02', cpu: 38, mem: 55, restarts: 2, status: 'running' },
  { name: 'sales-copilot-88ae', image: 'obs/sales-copilot:v2.0', node: 'node-prod-01', cpu: 84, mem: 78, restarts: 0, status: 'running' },
  { name: 'judge-worker-4f0d', image: 'obs/judge:v1.1', node: 'node-prod-02', cpu: 12, mem: 34, restarts: 5, status: 'crash' },
  { name: 'doris-fe-0', image: 'apache/doris:2.1', node: 'node-prod-03', cpu: 55, mem: 66, restarts: 1, status: 'running' },
];

export const DOMAINS: Record<string, DomainSpec> = {
  middleware: {
    id: 'middleware', label: '中间件', icon: 'layers',
    kpis: [
      { key: 'kafka_lag', label: 'Kafka 积压', unit: '条', base: 12400, amp: 900, bad: 20000, col: 'lag' },
      { key: 'es_reject', label: 'ES 线程池拒绝', unit: '次/min', base: 6, amp: 3, bad: 20, col: 'reject' },
      { key: 'nginx_5xx', label: 'Nginx 5xx', unit: '%', base: 0.8, amp: 0.3, bad: 1.5, cap: [0, 100], col: 'err5xx' },
      { key: 'redis_hit', label: 'Redis 命中率', unit: '%', base: 96.2, amp: 1.2, cap: [85, 100], col: 'hit' },
    ],
    charts: [
      { key: 'kafka_lag', label: 'Kafka 积压', unit: '条', base: 12400, amp: 900, col: 'lag' },
      { key: 'nginx_5xx', label: 'Nginx 5xx %', unit: '%', base: 0.8, amp: 0.3, cap: [0, 100], col: 'err5xx' },
    ],
    cols: [
      { key: 'name', label: '实例' }, { key: 'kind', label: '类型' }, { key: 'role', label: '角色' },
      { key: 'qps', label: '吞吐', right: true }, { key: 'lag', label: '积压', right: true },
      { key: 'reject', label: '拒绝', right: true }, { key: 'err5xx', label: '5xx %', right: true },
      { key: 'hit', label: '命中率 %', right: true }, { key: 'state', label: '状态' },
    ],
    // 每个实例只带自己适用的指标；KPI 只统计有该列的实例
    rows: [
      { name: 'kafka-broker-01', kind: 'kafka', role: 'broker', qps: 8200, lag: 11800, state: 'ok' },
      { name: 'kafka-broker-02', kind: 'kafka', role: 'broker', qps: 7900, lag: 15200, state: 'warn' },
      { name: 'es-data-03', kind: 'es', role: 'data', qps: 1400, reject: 6, state: 'warn' },
      { name: 'nginx-gw-03', kind: 'nginx', role: 'gateway', qps: 2100, err5xx: 1.2, state: 'warn' },
      { name: 'redis-cache-02', kind: 'redis', role: 'replica', qps: 26000, hit: 96.4, state: 'ok' },
    ],
  },
  db: {
    id: 'db', label: '数据库', icon: 'db',
    kpis: [
      { key: 'mysql_qps', label: 'MySQL QPS', unit: 'q/s', base: 3200, amp: 260, col: 'qps', where: ['engine', 'mysql'] },
      { key: 'mysql_slow', label: '慢查询', unit: '次/min', base: 37, amp: 9, bad: 50, col: 'slow', where: ['engine', 'mysql'] },
      { key: 'mysql_lag', label: '主从延迟', unit: 's', base: 1.8, amp: 0.6, bad: 3, col: 'lag', where: ['engine', 'mysql'] },
      { key: 'redis_mem', label: 'Redis 内存', unit: '%', base: 68, amp: 4, bad: 80, cap: [0, 100], col: 'mem' },
    ],
    charts: [
      { key: 'mysql_qps', label: 'MySQL QPS', unit: 'q/s', base: 3200, amp: 260, col: 'qps', where: ['engine', 'mysql'] },
      { key: 'mysql_slow', label: '慢查询', unit: '次/min', base: 37, amp: 9, col: 'slow', where: ['engine', 'mysql'] },
    ],
    cols: [
      { key: 'name', label: '实例' }, { key: 'engine', label: '引擎' }, { key: 'role', label: '角色' },
      { key: 'qps', label: 'QPS', right: true }, { key: 'slow', label: '慢查询', right: true },
      { key: 'lag', label: '延迟 s', right: true }, { key: 'mem', label: '内存 %', right: true },
      { key: 'state', label: '状态' },
    ],
    rows: [
      { name: 'mysql-order-01', engine: 'mysql', role: 'master', qps: 3200, slow: 37, lag: 0.4, state: 'warn' },
      { name: 'mysql-order-02', engine: 'mysql', role: 'replica', qps: 1180, slow: 4, lag: 1.8, state: 'ok' },
      { name: 'redis-cache-01', engine: 'redis', role: 'master', qps: 38000, mem: 83, state: 'warn' },
    ],
  },
  host: {
    id: 'host', label: '主机', icon: 'host',
    kpis: [
      { key: 'cpu', label: 'CPU 使用', unit: '%', base: 41, amp: 6, cap: [0, 100], col: 'cpu' },
      { key: 'mem', label: '内存使用', unit: '%', base: 63, amp: 5, cap: [0, 100], col: 'mem' },
      { key: 'disk', label: '磁盘使用', unit: '%', base: 71, amp: 2, bad: 85, cap: [0, 100], col: 'disk' },
      { key: 'load', label: 'Load1', unit: '', base: 2.4, amp: 0.8, col: 'load' },
    ],
    charts: [
      { key: 'cpu', label: 'CPU %', unit: '%', base: 41, amp: 6, cap: [0, 100], col: 'cpu' },
      { key: 'mem', label: '内存 %', unit: '%', base: 63, amp: 5, cap: [0, 100], col: 'mem' },
    ],
    cols: [
      { key: 'host', label: '主机' }, { key: 'zone', label: '可用区' },
      { key: 'cpu', label: 'CPU %', right: true }, { key: 'mem', label: '内存 %', right: true },
      { key: 'disk', label: '磁盘 %', right: true }, { key: 'load', label: 'Load1', right: true },
      { key: 'state', label: '状态' },
    ],
    rows: [
      { host: 'node-prod-01', zone: 'cn-north-a', cpu: 41, mem: 63, disk: 64, load: 1.8, state: 'ok' },
      { host: 'node-prod-02', zone: 'cn-north-a', cpu: 68, mem: 81, disk: 88, load: 6.1, state: 'bad' },
      { host: 'node-prod-03', zone: 'cn-north-b', cpu: 22, mem: 44, disk: 51, load: 0.9, state: 'ok' },
      // Host Map 演示需要一定规模：12 台（前 3 台挂容器/DB 实例，其余为普通业务机）
      ...Array.from({ length: 9 }, (_, i) => {
        const n = i + 4;
        const cpu = Math.round(hash('hcpu' + i) * 74) + 8;
        const mem = Math.round(hash('hmem' + i) * 50) + 30;
        const disk = Math.round(hash('hdsk' + i) * 40) + 45;
        return { host: `node-prod-${String(n).padStart(2, '0')}`,
          zone: n % 3 === 0 ? 'cn-north-b' : 'cn-north-a',
          cpu, mem, disk, load: +(cpu / 100 * 8 + 0.3).toFixed(1),
          state: cpu > 85 ? 'bad' : cpu > 70 ? 'warn' : 'ok' };
      }),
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
  // 桶宽随跨度自适应：7 天仍按 1 分钟切会变成几千根 1px 细线（图看起来像噪点）。
  const span = rows.length > 1 ? Math.max(...rows.map(r => r.ts)) - Math.min(...rows.map(r => r.ts)) : 3600_000;
  const bucket = span > 3 * 86400_000 ? 3600_000        // >3 天 → 1 小时
    : span > 86400_000 ? 900_000                        // >1 天 → 15 分钟
      : span > 6 * 3600_000 ? 300_000                   // >6 小时 → 5 分钟
        : 60_000;
  for (const r of rows) {
    const k = Math.floor(r.ts / bucket) * bucket;
    const cur = m.get(k) ?? { value: 0, errors: 0 };
    cur.value += 1;
    if (r.level === 'ERROR') cur.errors += 1;
    m.set(k, cur);
  }
  return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([ts, v]) => ({ ts, ...v }));
}

/**
 * 服务 → 外部依赖（数据库/中间件实例）。
 * 真实环境由链路 span 的 db.system / peer.service / net.peer.name 推导；
 * 这里先给一份示例，保证 APM 服务详情能跳到基础设施。
 */
export const SERVICE_DEPS: Record<string, { kind: 'db' | 'middleware'; instance: string; type: string; ops: number; p95: string; errors: number }[]> = {
  'cs-agent': [
    { kind: 'db', instance: 'mysql-order-01', type: 'MySQL', ops: 1820, p95: '18ms', errors: 0.2 },
    { kind: 'middleware', instance: 'redis-cache-01', type: 'Redis', ops: 9600, p95: '2ms', errors: 0 },
  ],
  'sales-copilot': [
    { kind: 'db', instance: 'mysql-order-01', type: 'MySQL', ops: 640, p95: '24ms', errors: 0.1 },
    { kind: 'middleware', instance: 'kafka-broker-01', type: 'Kafka', ops: 320, p95: '12ms', errors: 0.4 },
  ],
  'dev-assistant': [
    { kind: 'db', instance: 'mysql-order-02', type: 'MySQL', ops: 210, p95: '9ms', errors: 0 },
    { kind: 'middleware', instance: 'redis-cache-02', type: 'Redis', ops: 2400, p95: '1ms', errors: 0 },
  ],
  'support-agent': [
    { kind: 'db', instance: 'mysql-order-01', type: 'MySQL', ops: 96, p95: '21ms', errors: 0 },
  ],
};

/**
 * 日志模板归一：长 hex（trace/pod id）→ <id>，所有数字（含 640ms、u_10032）→ <n>。
 * 之前只替换"独立数字"，640ms 里的 640 不被替换，导致同一条日志裂成多个"模式"。
 */
export const templateOf = (body: string) =>
  String(body)
    .replace(/\b[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/\d+(\.\d+)?/g, '<n>');
