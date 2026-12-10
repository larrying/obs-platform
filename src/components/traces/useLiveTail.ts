// J1 实时跟随（live tail）：每 intervalMs 把「重跑当前查询」这件事推一格。
//
// 这个 hook 不取数、也不改 useTraceQuery：它只返回一个递增的 tick，页面把它并进现有的
// runTick（刷新/重试走的就是那条路），所以查询语义、去重、错误处理都还是原来那一套。
//
// 暂停条件复用页面级自动刷新的判断（hooks.ts）：后台标签页不 tick，用户正在输入框/弹窗里
// 操作时也不 tick —— 否则每 3s 一次的刷新会把人正在打的字和看了一半的抽屉冲掉。
import { useEffect, useState } from 'react';
import { pageBusy } from '../../hooks';

/** 跟随间隔：3s 是「看得见新链路，又不至于把后端打满」的折中。 */
export const LIVE_TAIL_MS = 3000;

export function useLiveTail(enabled: boolean, intervalMs: number = LIVE_TAIL_MS): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!enabled || intervalMs <= 0) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return; // 后台标签页不刷
      if (pageBusy()) return; // 别打断正在操作的人（输入框 / 弹窗 / 抽屉）
      setTick(v => v + 1);
    }, intervalMs);
    // 关掉开关、组件卸载都停表：不留下没人认领的定时器
    return () => clearInterval(timer);
  }, [enabled, intervalMs]);
  return tick;
}
