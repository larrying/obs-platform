// 批量动作的前端半边：提交 → 轮询 → 终态。
//
// 页面只调这个 hook，不自己拼 fetch/轮询：批量接口是 202 + 任务 id 的异步契约
// （见 server/internal/api/batch_api.go），把轮询藏在页面里，每个用到的页面都要
// 再写一遍"多久轮一次、什么时候停、失败原因怎么显示"。
import { useCallback, useEffect, useRef, useState } from 'react';
import { currentEnv, currentNamespace } from '../../data/agentApi';

export type BatchStatus = 'queued' | 'running' | 'completed' | 'partial' | 'failed';

/** 与后端 *batch.Job 的轮询响应一致（Rows 不走轮询，CSV 走 /download）。 */
export interface BatchJob {
  id: string;
  action: string;
  status: BatchStatus;
  total: number;
  done: number;
  failed: number;
  error?: string;
  created_ms: number;
  finished_ms: number;
  truncated: boolean;
}

export interface BatchRequest {
  action: 'trace_delete' | 'score_delete' | 'trace_export';
  trace_ids?: string[];
  filter?: string;
  from?: number;
  to?: number;
  evaluator?: string;
}

const BASE = '/api/v1';
/** 400ms 一次：删除/导出在 SQLite 上通常是百毫秒级，再慢也只是多几个小请求。 */
const POLL_MS = 400;
/** 兜底上限：任务真的卡死时让按钮恢复，而不是永远"处理中…"。 */
const POLL_TIMEOUT_MS = 5 * 60_000;

/**
 * 带上当前 env/namespace 作用域，与 agentApi 里 withEnv 的口径一致：
 * 多环境门户靠 ?env= 转发到对应实例，命名空间作用域靠 ?namespace= 收窄；
 * 批量动作少带一个，就可能删到别的命名空间/环境的数据。
 */
function withScope(path: string): string {
  const parts: string[] = [];
  const env = currentEnv();
  if (env) parts.push(`env=${encodeURIComponent(env)}`);
  const sys = currentNamespace();
  if (sys) parts.push(`namespace=${encodeURIComponent(sys)}`);
  const url = `${BASE}${path}`;
  return parts.length ? `${url}${path.includes('?') ? '&' : '?'}${parts.join('&')}` : url;
}

/** 导出下载地址：轮询拿到任务 id 之后直接跳这个地址。 */
export function batchDownloadUrl(id: string): string {
  return withScope(`/batch/${encodeURIComponent(id)}/download`);
}

/**
 * 后端的中文原因必须原样透出：批量动作失败时用户要知道"一次最多 2000 条"
 * 这类可操作的信息，而不是一句 "400 Bad Request"。
 */
async function readError(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === 'object' && 'error' in body) {
      const msg = (body as { error?: unknown }).error;
      if (typeof msg === 'string' && msg.trim()) return msg;
    }
  } catch {
    // 不是 JSON（网关错误页/反向代理），退化成状态码 + 原文
  }
  return `${res.status} ${text.slice(0, 160)}`;
}

const TERMINAL: BatchStatus[] = ['completed', 'partial', 'failed'];

/**
 * useBatchJob 提交一次批量动作并轮询到终态。
 * 返回的 run 成功时给出终态任务（status 可能是 failed/partial，原因在 job.error），
 * 提交/网络层失败时返回 null，并把中文原因留在 error 上（页面必须展示）。
 */
export function useBatchJob() {
  const [job, setJob] = useState<BatchJob | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 组件卸载后不再 setState；轮询循环每轮检查一次
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const run = useCallback(async (req: BatchRequest): Promise<BatchJob | null> => {
    setBusy(true);
    setError(null);
    setJob(null);
    try {
      const res = await fetch(withScope('/batch'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req),
        cache: 'no-store',
      });
      if (!res.ok) {
        const msg = await readError(res);
        if (alive.current) setError(msg);
        return null;
      }
      const created = (await res.json()) as { job?: BatchJob };
      if (!created.job) {
        if (alive.current) setError('批量动作没有返回任务 id');
        return null;
      }
      let cur: BatchJob = created.job;
      if (alive.current) setJob(cur);
      const deadline = Date.now() + POLL_TIMEOUT_MS;
      while (!TERMINAL.includes(cur.status)) {
        if (Date.now() > deadline) {
          if (alive.current) setError('任务还没结束（超过 5 分钟），请稍后刷新查看');
          return null;
        }
        await new Promise(r => setTimeout(r, POLL_MS));
        if (!alive.current) return null;
        const poll = await fetch(withScope(`/batch/${encodeURIComponent(cur.id)}`), { cache: 'no-store' });
        if (!poll.ok) {
          const msg = await readError(poll);
          if (alive.current) setError(msg);
          return null;
        }
        const body = (await poll.json()) as { job?: BatchJob };
        if (!body.job) {
          if (alive.current) setError('批量任务查询没有返回任务');
          return null;
        }
        cur = body.job;
        if (alive.current) setJob(cur);
      }
      if (cur.status !== 'completed' && alive.current) setError(cur.error ?? '任务失败（后端没给原因）');
      return cur;
    } catch (e) {
      // 网络层失败（断网、门户不可达）：同样不吞，页面看得见
      if (alive.current) setError(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      if (alive.current) setBusy(false);
    }
  }, []);

  return { job, busy, error, run };
}
