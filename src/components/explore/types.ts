import type { PromQuery, QueryError, QueryResult } from '../../data/metricPromApi';

export interface ResultCell {
  last?: QueryResult;
  current?: QueryResult;
  error?: QueryError | null;
  loading: boolean;
  refreshing: boolean;
  cancelled: boolean;
  startedAt: number;
  durationMs?: number;
  request?: {
    query: PromQuery;
    from: number;
    to: number;
    stepMs?: number;
  };
}

export interface HistoryRun {
  id: string;
  queries: PromQuery[];
  from: number;
  to: number;
  win?: string;
  ranAt: number;
  durationMs: number;
  seriesCount: number;
  starred: boolean;
  comment?: string;
}

