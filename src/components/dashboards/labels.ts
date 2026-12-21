import type { DashboardComponentLink } from '../../data/dashboardsApi';

const KIND_LABELS: Record<DashboardComponentLink['kind'], string> = {
  host: '主机',
  container: '容器',
  db: '数据库',
  middleware: '中间件',
};

const COMPONENT_LABELS: Record<string, string> = {
  host: '主机',
  container: '容器',
  'host/linux': 'Linux 主机',
  'container/kubernetes': 'Kubernetes',
  'db/postgres': 'PostgreSQL',
  'db/mysql': 'MySQL',
  'db/mongodb': 'MongoDB',
  'db/clickhouse': 'ClickHouse',
  'db/doris': 'Apache Doris',
  'db/sqlserver': 'SQL Server',
  'db/oracle': 'Oracle',
  'middleware/redis': 'Redis',
  'middleware/kafka': 'Kafka',
  'middleware/nginx': 'Nginx',
  'middleware/elasticsearch': 'Elasticsearch',
  'middleware/rabbitmq': 'RabbitMQ',
  'middleware/zookeeper': 'ZooKeeper',
  'middleware/etcd': 'etcd',
};

export function componentKindLabel(kind: DashboardComponentLink['kind']): string {
  return KIND_LABELS[kind] ?? kind;
}

export function componentLabel(kind: DashboardComponentLink['kind'] | string, component: string): string {
  return COMPONENT_LABELS[`${kind}/${component}`]
    ?? COMPONENT_LABELS[component]
    ?? component
    ?? kind;
}
