// 服务列表的「最后出现」显示：相对时间给人看，绝对时间放 title 供核对。
import { tsFull } from '../../ui';

/** 0 表示接口没给出（该服务在窗口内没有链路），渲染成「—」而不是「刚刚」。 */
export function lastSeenText(ms: number, now = Date.now()): string {
  if (!ms) return '—';
  const diff = Math.max(0, now - ms);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  return `${Math.floor(hour / 24)} 天前`;
}

export function lastSeenTitle(ms: number): string {
  return ms ? `最后一条链路开始于 ${tsFull(ms)}` : '窗口内没有该服务的链路';
}
