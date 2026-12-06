// 服务列表的「最后出现」列：窗口内最新一条链路的开始时间。
//
// 数据源是现有接口 GET /traces?service=<name>&limit=1（按 start_ms 倒序），不新增后端字段：
//   · 只有「链路」有明确的时间点，breakdown / servicemap 的聚合行里没有时间；
//   · 一次窗口变化取一次（不跟着 10s 自动刷新抖动），否则 200 行 × 每 10 秒会把库打满；
//   · 并发固定 6，单行失败只在那一行留空，不让整列变成「加载失败」。
import { useEffect, useMemo, useRef, useState } from 'react';
import { agentApi } from '../../data/agentApi';

const LOOKUP_CONCURRENCY = 6;

export function useServiceLastSeen(win: string, names: string[]): Record<string, number> {
  const [seen, setSeen] = useState<Record<string, number>>({});
  // 排序 + 去重后的名字集合：行的排序（点表头）不该触发重新查一遍
  const key = useMemo(() => Array.from(new Set(names)).sort().join('\u0001'), [names]);
  const keyRef = useRef(key);
  keyRef.current = key;

  useEffect(() => {
    const list = keyRef.current ? keyRef.current.split('\u0001') : [];
    if (!list.length) {
      setSeen({});
      return;
    }
    let alive = true;
    let cursor = 0;
    const out: Record<string, number> = {};
    const worker = async () => {
      while (alive && cursor < list.length) {
        const name = list[cursor++];
        try {
          const r = await agentApi.traceOf(win, name, 1);
          const newest = r.traces?.[0];
          if (newest) out[name] = newest.start_ms;
        } catch {
          // 单个服务查询失败就当「没取到」，不渲染成 0 或假时间
        }
      }
    };
    Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, list.length) }, worker))
      .then(() => { if (alive) setSeen({ ...out }); });
    return () => { alive = false; };
  }, [win, key]);

  return seen;
}
