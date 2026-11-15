// ============================================================================
// data.ts — 唯一的数据入口。
// 现在：mockDataSource（假数据，但字段形状就是真实协议的形状）。
// 以后：把 `export const ds` 换成 httpDataSource，页面一行不改。
//
// 真实实现的形状（后端就绪后照这个写）：
//   promQuery: GET /api/prom/api/v1/query_range?query=<key>&start&end&step
//   traces:    POST /api/sw/graphql  { queryBasicTraces | queryTrace }
//   logs:      POST /api/doris (SQL)  或 POST /api/es/_search
// ============================================================================
import type {
  DataSource, DomainCatalog, LogRow, MetricPoint, Service,
  SourceStatus, Trace, Span,
} from './types';

// ---------- 确定性伪随机（同一时间窗重复渲染不跳） ----------
function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) / 4294967295;
}
const noise = (k: string, t: number) => Math.sin(hash(k + '|' + t) * 6.283) * 0.5 + Math.sin(hash(k + '#' + t) * 12.566) * 0.5;
const now = () => Date.now();

function genSeries(key: string, fromMin: number, base: number, amp: number, periodMin: number, color?: string, axis?: 'left' | 'right') {
  const step = (fromMin > 180 ? 5 : 1) * 60000;
  const end = Math.floor(now() / step) * step;
  const points: MetricPoint[] = [];
  for (let t = end - fromMin * 60000; t <= end; t += step) {
    const p1 = 3 + Math.floor(hash(key) * 5);          // 3–7 分钟主周期
    const p2 = 11 + Math.floor(hash(key + '2') * 13);  // 次级慢波，故意不整除
    const phase = (t / (p1 * 60000)) * 6.283 + (t / (p2 * 60000)) * 3.1;
    const v = base + amp * Math.sin(phase + hash(key) * 6.283) * 0.7 + noise(key, Math.floor(t / step)) * amp * 0.8;
    points.push({ ts: t, value: Math.max(0, Number(v.toFixed(3))) });
  }
  return { name: key, points, color, axis };
}

// ---------- 服务目录（link 三键 = 关联可行性盘点的结果） ----------
const SERVICES: Service[] = [
  { name: 'order-api', domain: '应用', source: 'skywalking', pods: ['order-api-7d9f2-2xk', 'order-api-7d9f2-9pz'], rps: 820, err: 0.42, p95: 182, link: { metric: ['service', 'pod'], trace: ['service', 'pod', 'trace_id'], log: ['service', 'pod', 'trace_id'] } },
  { name: 'pay-gateway', domain: '应用', source: 'skywalking', pods: ['pay-gw-5b7c1-qq4'], rps: 415, err: 1.84, p95: 640, link: { metric: ['service'], trace: ['service', 'trace_id'], log: ['service', 'trace_id'] } },
  { name: 'user-center', domain: '应用', source: 'otel', pods: ['user-center-9x2-11a', 'user-center-9x2-77b'], rps: 610, err: 0.11, p95: 96, link: { metric: ['service', 'pod'], trace: ['service', 'pod', 'trace_id'], log: ['service', 'pod', 'trace_id'] } },
  { name: 'inventory', domain: '应用', source: 'skywalking', pods: ['inventory-3k8-ct1'], rps: 205, err: 0.36, p95: 240, link: { metric: ['service', 'pod'], trace: ['service', 'pod', 'trace_id'], log: ['service', 'pod'] } },
  { name: 'notify-worker', domain: '应用', source: 'otel', pods: ['notify-w-7f2-8hh'], rps: 96, err: 3.12, p95: 1200, link: { metric: ['service'], trace: ['service', 'pod', 'trace_id'], log: ['service'] } },
  { name: 'search-api', domain: '应用', source: 'skywalking', pods: ['search-api-4m1-zz0'], rps: 330, err: 0.28, p95: 155, link: { metric: ['service', 'pod'], trace: ['service', 'pod', 'trace_id'], log: ['service', 'trace_id'] } },
];

const SOURCES: SourceStatus[] = [
  { name: 'Prometheus', role: '指标', mode: '查询代理（PromQL）', targets: 158, latency: 42, state: 'ok', note: '不搬数据，透传 /api/v1/query_range' },
  { name: 'SkyWalking OAP', role: '链路', mode: '查询（GraphQL）', targets: 42, latency: 118, state: 'warn', note: '过渡期 SW 与 OTel 并行，按来源打标' },
  { name: 'Doris', role: '日志', mode: 'SQL 下推', targets: 1, latency: 260, state: 'ok', note: '与 ES 双写，按 index 字段区分' },
  { name: 'Elasticsearch', role: '日志', mode: '_search 下推', targets: 4, latency: 190, state: 'ok', note: '与 ES/Doris 双写，按 index 字段区分' },
];

// ---------- 领域指标目录（Prometheus exporter 命名） ----------
function catalogOf(id: string): DomainCatalog {
  const base = CATALOG_BASE[id];
  if (!base) throw new Error('unknown catalog ' + id);
  return base();
}

const CATALOG_BASE: Record<string, () => DomainCatalog> = {
  kafka: () => ({
    id: 'kafka', label: 'Kafka', exporter: 'kafka_exporter',
    kpis: [
      { k: 'kafka_consumergroup_lag', name: '消费组 Lag', base: 12400, amp: 3800, unit: '条', bad: 20000 },
      { k: 'kafka_produce_rate', name: '生产速率', base: 8200, amp: 900, unit: 'msg/s' },
      { k: 'kafka_isr_shrink', name: 'ISR 收缩', base: 1.4, amp: 1.2, unit: '次/min', bad: 4 },
      { k: 'kafka_e2e_latency', name: '端到端延迟', base: 62, amp: 18, unit: 'ms' },
    ],
    series: [
      { k: 'kafka_consumergroup_lag', name: 'lag / group-order', base: 12400, amp: 3800, period: 20 },
      { k: 'kafka_produce_rate', name: 'produce rate', base: 8200, amp: 900, period: 10 },
      { k: 'kafka_consume_rate', name: 'consume rate', base: 7600, amp: 1100, period: 14 },
    ],
    table: {
      cols: [{ key: 'topic', label: 'topic' }, { key: 'group', label: '消费组' }, { key: 'lag', label: 'lag' }, { key: 'offset', label: 'offset' }, { key: 'partitions', label: '分区' }, { key: 'state', label: '状态' }],
      rows: [
        { topic: 'order-topic', group: 'group-order', lag: 12400, offset: 88123412, partitions: 12, state: 'warn' },
        { topic: 'pay-topic', group: 'group-pay', lag: 320, offset: 22114411, partitions: 6, state: 'ok' },
        { topic: 'notify-topic', group: 'group-notify', lag: 48210, offset: 9912871, partitions: 8, state: 'bad' },
        { topic: 'search-topic', group: 'group-search', lag: 810, offset: 44120998, partitions: 10, state: 'ok' },
      ],
    },
  }),
  es: () => ({
    id: 'es', label: 'Elasticsearch', exporter: 'elasticsearch_exporter',
    kpis: [
      { k: 'es_cluster_health', name: '集群状态', base: 1, amp: 0, unit: 'yellow=1', bad: 1 },
      { k: 'es_search_rate', name: '查询速率', base: 1400, amp: 260, unit: 'q/s' },
      { k: 'es_threadpool_rejected', name: '线程池拒绝', base: 6, amp: 9, unit: '次/min', bad: 10 },
      { k: 'es_jvm_heap_percent', name: 'JVM Heap', base: 78, amp: 6, unit: '%', bad: 85 },
    ],
    series: [
      { k: 'es_search_rate', name: 'search rate', base: 1400, amp: 260, period: 9 },
      { k: 'es_index_rate', name: 'index rate', base: 620, amp: 180, period: 12 },
      { k: 'es_query_p99', name: 'query p99 (ms)', base: 180, amp: 90, period: 16, axis: 'right' },
    ],
    table: {
      cols: [{ key: 'node', label: '节点' }, { key: 'role', label: '角色' }, { key: 'heap', label: 'heap %' }, { key: 'shards', label: 'shards' }, { key: 'state', label: '状态' }],
      rows: [
        { node: 'es-data-01', role: 'data', heap: 78, shards: 412, state: 'warn' },
        { node: 'es-data-02', role: 'data', heap: 61, shards: 408, state: 'ok' },
        { node: 'es-data-03', role: 'data', heap: 88, shards: 421, state: 'bad' },
        { node: 'es-master-01', role: 'master', heap: 42, shards: 0, state: 'ok' },
      ],
    },
  }),
  nginx: () => ({
    id: 'nginx', label: 'Nginx', exporter: 'nginx_exporter',
    kpis: [
      { k: 'nginx_requests_rate', name: '请求速率', base: 5200, amp: 900, unit: 'req/s' },
      { k: 'nginx_5xx_ratio', name: '5xx 比例', base: 0.8, amp: 1.2, unit: '%', bad: 1.5 },
      { k: 'nginx_upstream_timeout', name: '上游超时', base: 12, amp: 14, unit: '次/min', bad: 20 },
      { k: 'nginx_active_connections', name: '活跃连接', base: 6200, amp: 800, unit: '个' },
    ],
    series: [
      { k: 'nginx_requests_rate', name: 'requests/s', base: 5200, amp: 900, period: 8 },
      { k: 'nginx_5xx_ratio', name: '5xx %', base: 0.8, amp: 1.2, period: 18, axis: 'right' },
      { k: 'nginx_upstream_p95', name: 'upstream p95 (ms)', base: 210, amp: 80, period: 13 },
    ],
    table: {
      cols: [{ key: 'host', label: '节点' }, { key: 'zone', label: '可用区' }, { key: 'rps', label: 'req/s' }, { key: 'state', label: '状态' }],
      rows: [
        { host: 'nginx-gw-01', zone: 'cn-north', rps: 2600, state: 'ok' },
        { host: 'nginx-gw-02', zone: 'cn-north', rps: 2400, state: 'ok' },
        { host: 'nginx-gw-03', zone: 'cn-east', rps: 2100, state: 'warn' },
      ],
    },
  }),
  mysql: () => ({
    id: 'mysql', label: 'MySQL', exporter: 'mysqld_exporter',
    kpis: [
      { k: 'mysql_global_status_queries', name: 'QPS', base: 3200, amp: 520, unit: 'q/s' },
      { k: 'mysql_slow_queries', name: '慢查询', base: 37, amp: 22, unit: '次/min', bad: 50 },
      { k: 'mysql_threads_connected', name: '连接数', base: 420, amp: 90, unit: '/1000' },
      { k: 'mysql_slave_lag', name: '主从延迟', base: 1.8, amp: 1.6, unit: 's', bad: 3 },
    ],
    series: [
      { k: 'mysql_global_status_queries', name: 'QPS（order_db）', base: 3200, amp: 520, period: 11 },
      { k: 'mysql_slow_queries', name: 'slow queries/min', base: 37, amp: 22, period: 17, axis: 'right' },
      { k: 'mysql_slave_lag', name: 'replica lag (s)', base: 1.8, amp: 1.6, period: 21 },
    ],
    table: {
      cols: [{ key: 'instance', label: '实例' }, { key: 'role', label: '角色' }, { key: 'qps', label: 'QPS' }, { key: 'slow', label: '慢查询' }, { key: 'state', label: '状态' }],
      rows: [
        { instance: 'mysql-order-01:3306', role: 'master', qps: 3200, slow: 37, state: 'warn' },
        { instance: 'mysql-order-02:3306', role: 'replica', qps: 1180, slow: 4, state: 'ok' },
        { instance: 'mysql-user-01:3306', role: 'master', qps: 940, slow: 2, state: 'ok' },
      ],
    },
  }),
  redis: () => ({
    id: 'redis', label: 'Redis', exporter: 'redis_exporter',
    kpis: [
      { k: 'redis_keyspace_hit_ratio', name: '命中率', base: 96.2, amp: 2.4, unit: '%' },
      { k: 'redis_connected_clients', name: '连接数', base: 1800, amp: 220, unit: '个' },
      { k: 'redis_evicted_keys', name: '淘汰 key', base: 12, amp: 18, unit: '次/min', bad: 30 },
      { k: 'redis_memory_used_percent', name: '内存使用', base: 68, amp: 5, unit: '%', bad: 80 },
    ],
    series: [
      { k: 'redis_keyspace_hit_ratio', name: 'hit rate %', base: 96.2, amp: 2.4, period: 15 },
      { k: 'redis_ops', name: 'ops/s', base: 38000, amp: 6000, period: 7 },
      { k: 'redis_evicted_keys', name: 'evicted/min', base: 12, amp: 18, period: 19, axis: 'right' },
    ],
    table: {
      cols: [{ key: 'instance', label: '实例' }, { key: 'role', label: '角色' }, { key: 'mem', label: '内存 %' }, { key: 'evict', label: '淘汰/min' }, { key: 'state', label: '状态' }],
      rows: [
        { instance: 'redis-cache-01:6379', role: 'master', mem: 68, evict: 12, state: 'warn' },
        { instance: 'redis-cache-02:6379', role: 'replica', mem: 41, evict: 0, state: 'ok' },
        { instance: 'redis-session-01:6379', role: 'master', mem: 33, evict: 0, state: 'ok' },
      ],
    },
  }),
  host: () => ({
    id: 'host', label: '主机', exporter: 'node_exporter',
    kpis: [
      { k: 'node_cpu_usage', name: 'CPU 使用', base: 41, amp: 12, unit: '%' },
      { k: 'node_memory_usage', name: '内存使用', base: 63, amp: 9, unit: '%' },
      { k: 'node_filesystem_usage', name: '磁盘使用', base: 71, amp: 6, unit: '%', bad: 85 },
      { k: 'node_load1', name: 'Load1', base: 2.4, amp: 1.1, unit: '' },
    ],
    series: [
      { k: 'node_cpu_usage', name: 'CPU %', base: 41, amp: 12, period: 10 },
      { k: 'node_memory_usage', name: 'Memory %', base: 63, amp: 9, period: 14 },
      { k: 'node_filesystem_usage', name: 'Disk %', base: 71, amp: 6, period: 30, axis: 'right' },
    ],
    table: {
      cols: [{ key: 'host', label: '主机' }, { key: 'ip', label: 'IP' }, { key: 'zone', label: '可用区' }, { key: 'cpu', label: 'CPU %' }, { key: 'mem', label: '内存 %' }, { key: 'disk', label: '磁盘 %' }, { key: 'state', label: '状态' }],
      rows: [
        { host: 'node-prod-01', ip: '10.20.1.11', zone: 'cn-north-a', cpu: 41, mem: 63, disk: 71, state: 'ok' },
        { host: 'node-prod-02', ip: '10.20.1.12', zone: 'cn-north-a', cpu: 68, mem: 81, disk: 88, state: 'bad' },
        { host: 'node-prod-03', ip: '10.20.1.13', zone: 'cn-north-b', cpu: 22, mem: 44, disk: 39, state: 'ok' },
        { host: 'node-prod-04', ip: '10.20.2.11', zone: 'cn-east-a', cpu: 55, mem: 72, disk: 64, state: 'warn' },
      ],
    },
  }),
};

// ---------- trace 生成（SW segment / OTel span 归一化后同形） ----------
function buildTrace(id: string, svc: Service, startMs: number, mode: 'ok' | 'slow' | 'error'): Trace {
  const entry = 40 + Math.floor(hash(id) * 120) + (mode === 'slow' ? 600 : 0);
  // 子 span 严格 ⊂ 父 span：占父耗时的 35%–65%，起点落在父的前 20% 内
  const fit = (frac: number) => Math.max(1, Math.round(entry * frac));
  const db = fit(0.45 + hash(id + 'db') * 0.2);
  const cache = Math.max(1, fit(0.03 + hash(id + 'c') * 0.05));
  const mq = Math.max(1, fit(0.06 + hash(id + 'm') * 0.08));
  const dep = fit(0.25 + hash(id + 'd') * 0.2);
  const dbOff = Math.max(2, Math.round(entry * 0.04));
  const sid = id.slice(-6);
  const mk = (sfx: string, name: string, kind: Span['kind'], parent: string, off: number, dur: number, status: 'ok' | 'error', attrs: Span['attrs'] = {}): Span => ({
    spanId: sid + '-' + sfx, parentSpanId: parent ? sid + '-' + parent : '', name, service: svc.name,
    kind, start: startMs + off, duration: dur, status, source: svc.source, attrs,
  });
  const spans: Span[] = [
    mk('00', 'GET /api/v1/orders', 'entry', '', 0, entry, mode === 'error' ? 'error' : 'ok', { 'http.route': '/api/v1/orders', 'http.status_code': mode === 'error' ? 500 : 200 }),
    mk('01', 'SELECT orders WHERE user_id', 'db', '00', dbOff, db, 'ok', { 'db.system': 'mysql', 'db.statement': 'SELECT * FROM orders WHERE user_id=?', 'sw.component_id': 109 }),
    mk('02', 'GET user:cache:7f2c', 'cache', '00', 3, cache, 'ok', { 'db.system': 'redis', 'cache.hit': true }),
    { ...mk('03', 'pay-gateway POST /charge', 'rpc', '00', 12, dep, mode === 'error' ? 'error' : 'ok', { 'rpc.service': 'pay-gateway', 'sw.ref_type': 'CrossProcess' }), service: 'pay-gateway' },
    mk('04', 'kafka produce order-topic', 'mq', '00', Math.max(2, entry - mq - 4), mq, 'ok', { 'messaging.system': 'kafka', 'messaging.destination': 'order-topic' }),
    mk('05', 'SELECT user_profile', 'db', '01', Math.round(db * 0.2), Math.round(db * 0.5), 'ok', { 'db.system': 'mysql', 'db.statement': 'SELECT * FROM user_profile WHERE id=?' }),
  ];
  const end = Math.max(...spans.map(x => x.start + x.duration));
  return {
    traceId: id, source: svc.source, service: svc.name, start: startMs,
    duration: end - startMs, status: mode === 'error' ? 'error' : 'ok', spans, logCount: mode === 'error' ? 7 : 3,
  };
}

function makeTraces(service: string, n: number): Trace[] {
  const svc = SERVICES.find(s => s.name === service) ?? SERVICES[0];
  const out: Trace[] = [];
  for (let i = 0; i < n; i++) {
    const r = hash(service + i);
    const mode: 'ok' | 'slow' | 'error' = r > 0.72 ? 'error' : r > 0.42 ? 'slow' : 'ok';
    const id = 'trace-' + (svc.source === 'skywalking' ? 'sw-' : 'ot-') + Math.floor(r * 1e9).toString(16).padStart(12, '0');
    out.push(buildTrace(id, svc, now() - i * 47000 - 12000, mode));
  }
  return out;
}

// ---------- 日志 ----------
const LOG_TEMPLATES: [LogRow['level'], string][] = [
  ['INFO', 'handled GET /api/v1/orders in {ms}ms status=200'],
  ['WARN', 'slow query detected: SELECT orders WHERE user_id=? took {ms}ms'],
  ['ERROR', 'upstream pay-gateway failed: context deadline exceeded after {ms}ms'],
  ['ERROR', 'redis GET user:cache:7f2c failed: i/o timeout'],
  ['INFO', 'kafka produce order-topic partition=3 offset={off}'],
  ['WARN', 'connection pool exhausted (waiting=12, max=100)'],
  ['INFO', 'audit: user=u_10231 action=create_order order=o_{off}'],
  ['ERROR', 'panic recovered in handler: nil map access at order.go:212'],
];

function makeLogs(q: { service?: string; text?: string; index?: 'doris' | 'es' | 'all'; n?: number; fromMin?: number; traceId?: string }): LogRow[] {
  const n = q.n ?? 40;
  const out: LogRow[] = [];
  for (let i = 0; i < n; i++) {
    const r = hash('log' + (q.service ?? '') + i);
    const svc = q.service
      ? (SERVICES.find(x => x.name === q.service) ?? SERVICES[0])
      : SERVICES[Math.floor(r * SERVICES.length)];
    const lr = hash('t' + i + (q.service ?? ''));
    const level: LogRow['level'] = lr > 0.90 ? 'ERROR' : lr > 0.70 ? 'WARN' : 'INFO';
    const pool = LOG_TEMPLATES.filter(t => t[0] === level);
    const tpl = pool[Math.floor(hash('tt' + i) * pool.length)][1];
    const body = tpl.replace('{ms}', String(Math.floor(20 + hash('m' + i) * 900))).replace('{off}', String(Math.floor(hash('o' + i) * 1e6)));
    if (q.text && !(body + level).toLowerCase().includes(q.text.toLowerCase())) continue;
    const hasTrace = svc.link.log.includes('trace_id') && hash('h' + i + svc.name) > 0.32;
    out.push({
      id: 'log-' + i + '-' + Math.floor(hash('id' + i) * 1e6),
      ts: now() - i * 9000 - Math.floor(r * 4000),
      level, service: svc.name,
      pod: svc.link.log.includes('pod') ? svc.pods[0] : '',
      traceId: hasTrace ? 'trace-' + (svc.source === 'skywalking' ? 'sw-' : 'ot-') + Math.floor(hash('x' + i) * 1e9).toString(16).padStart(12, '0') : '',
      body,
      index: hash('s' + i) > 0.5 ? 'doris' : 'es',
    });
  }
  const cutoff = q.fromMin ? now() - q.fromMin * 60000 : 0;
  return out
    .filter(l => !q.index || q.index === 'all' || l.index === q.index)
    .filter(l => l.ts >= cutoff)
    .filter(l => !q.traceId || l.traceId === q.traceId)
    .sort((a, b) => b.ts - a.ts);
}

// ---------- 导出：mock 实现 ----------
export const mockDataSource: DataSource = {
  services: () => SERVICES,
  sources: () => SOURCES,
  catalog: catalogOf,
  promQuery: (key, fromMin) => {
    const spec = Object.values(CATALOG_BASE)
      .map(f => f())
      .flatMap(c => c.series)
      .find(s => s.k === key);
    if (!spec) return { series: [], source: 'prometheus' };
    return { series: [genSeries(spec.name, fromMin, spec.base, spec.amp, spec.period, undefined, spec.axis)], source: 'prometheus' };
  },
  traces: (service, n = 6) => makeTraces(service, n),
  traceById: (id) => {
    // 先在「所有服务 × 40 条」的确定性集合里找同一条；找不到才降级造一条，
    // 但会打上 reconstructed 标记，避免 UI 假装它是真实链路。
    for (const s of SERVICES) {
      const hit = makeTraces(s.name, 40).find(t => t.traceId === id);
      if (hit) return hit;
    }
    const source: Trace['source'] = id.includes('-sw-') ? 'skywalking' : 'otel';
    const svc = SERVICES.find(s => s.source === source) ?? SERVICES[0];
    const r = hash(id);
    return { ...buildTrace(id, svc, now() - Math.floor(r * 3600000) - 60000, r > 0.7 ? 'error' : r > 0.4 ? 'slow' : 'ok'), reconstructed: true } as Trace;
  },
  logs: makeLogs,
  logHistogram: (fromMin) => {
    const step = fromMin > 180 ? 5 * 60000 : 60000;
    const end = Math.floor(now() / step) * step;
    const pts: MetricPoint[] = [];
    for (let t = end - fromMin * 60000; t <= end; t += step) {
      const slow = 1 + 0.9 * Math.sin((t / 600000) * 6.283 + 1.1);       // 10 分钟周期的起伏
      const base = 90 * slow + 220 * Math.exp(-Math.pow((t - end + 12 * 60000) / (9 * 60000), 2)); // 中途一个尖峰
      pts.push({ ts: t, value: Math.max(3, Math.round(base + noise('lh', Math.floor(t / step)) * 38)) });
    }
    return pts;
  },
};

// 页面统一从这里拿数据；换成真实实现时只改这一行。
export const ds: DataSource = mockDataSource;
