/** 实验状态的中文展示：接口仍返回 done/running/failed，界面不直接暴露原始值。 */
export function experimentStatusText(status?: string): string {
  switch ((status || '').trim().toLowerCase()) {
    case 'done':
    case 'completed':
      return '已完成';
    case 'running':
    case 'queued':
    case 'pending':
      return '运行中';
    case 'failed':
    case 'error':
      return '失败';
    case 'draft':
      return '草稿';
    default:
      return status || '草稿';
  }
}

export function experimentStatusTone(status?: string): 'ok' | 'warn' | 'bad' | 'plain' {
  const key = (status || '').trim().toLowerCase();
  if (key === 'done' || key === 'completed') return 'ok';
  if (key === 'failed' || key === 'error') return 'bad';
  if (key === 'running' || key === 'queued' || key === 'pending') return 'warn';
  return 'plain';
}
