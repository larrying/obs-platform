// 评分明细的唯一来源：GET /api/v1/evaluations/scores（一次取窗口内全部评估器的评分，
// 后端把 limit 钳在 500）。字段按真实响应建模 —— source / app / namespace 都在响应里，
// 而 src/data/agentApi.ts 的 AScore 没有这几个（那份契约给旧页面用，本车道不动它）。
import { currentEnv, currentNamespace, winParams } from '../../data/agentApi';

export interface ScoreRow {
  id: number;
  run_id: string;
  trace_id: string;
  span_id?: string;
  evaluator: string;
  /** 已归一到 [0,1]（后端写入时就归一，见 eval.go 的 normalize） */
  score: number;
  label: string;
  reasoning?: string;
  /** rule（评估器自动跑） / human（人工评分） */
  source?: string;
  ts_ms?: number;
  service?: string;
  app?: string;
  namespace?: string;
  agent?: string;
  model?: string;
  prompt_version?: string;
  threshold?: number;
}

/** 后端 limit 上限就是 500；超过时靠响应里的 total 判断「被截断」，页面上必须说明。 */
export const SCORE_LIMIT = 500;

/**
 * 取一个时间窗内的评分明细。win 支持 '6h' 与绝对区间 '<fromMs>~<toMs>'（winParams 拆成 from/to）。
 * env / namespace 与其它页面同一套来源，避免切了命名空间后统计口径和列表页不一致。
 */
export async function fetchScores(
  win: string,
  opts: { namespace?: string } = {},
): Promise<{ scores: ScoreRow[]; total: number }> {
  const qs = new URLSearchParams({ ...winParams(win), limit: String(SCORE_LIMIT) });
  const env = currentEnv();
  if (env) qs.set('env', env);
  const sys = opts.namespace || currentNamespace();
  if (sys) qs.set('namespace', sys);
  const res = await fetch(`/api/v1/evaluations/scores?${qs.toString()}`, {
    headers: { Accept: 'application/json' },
    // no-store：刷新按钮与自动刷新必须真的走网络，不能吃浏览器缓存
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 160)}`);
  const j = (await res.json()) as { scores?: ScoreRow[]; total?: number };
  const scores = Array.isArray(j.scores) ? j.scores : [];
  const total = Number(j.total);
  return { scores, total: Number.isFinite(total) ? total : scores.length };
}
