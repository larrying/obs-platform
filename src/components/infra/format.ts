import type { InfraKind } from './infraApi';

export const KIND_LABEL: Record<InfraKind, string> = {
  host: '主机',
  db: '数据库',
  middleware: '中间件',
};
