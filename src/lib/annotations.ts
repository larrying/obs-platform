/** 标注入队接口的反馈文案：幂等跳过时不能再说「已加入」。 */
export function enqueueFeedback(r: { enqueued?: number; skipped?: number }): string {
  const enqueued = Number(r.enqueued ?? 0);
  const skipped = Number(r.skipped ?? 0);
  if (enqueued > 0) {
    return `已加入标注队列：${enqueued} 条${skipped ? `（跳过 ${skipped} 条已在队列）` : ''}`;
  }
  return skipped > 0 ? `已在标注队列中（跳过 ${skipped} 条）` : '已在标注队列中';
}
