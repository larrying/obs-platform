// 链路表格批量条上的两个动作：删除 / 导出 CSV。
//
// 挂在已有的行选工具条（traces-bulk）里，和「加入标注队列」并列：勾选 → 确认 →
// 后端异步任务 → 轮询 → 结果落地。删除要二次确认（链路连同 span/评分/标注一起删），
// 导出在任务完成后跳下载地址（CSV 由后端流式给出，不在前端拼）。
import { toast } from '../../ui';
import { batchDownloadUrl, useBatchJob } from './useBatchJob';

export function BatchTools({
  selected,
  onDeleted,
}: {
  /** 当前勾选的链路 id（工具条的 selected 集合）。 */
  selected: Set<string>;
  /** 删除成功后回调节器：页面清空选择并刷新列表。 */
  onDeleted: () => void;
}) {
  // 两个动作各一个 hook 实例：忙碌态/错误各自独立，删除跑着的时候导出按钮不显示"处理中…"。
  const del = useBatchJob();
  const exp = useBatchJob();
  const ids = [...selected];
  const busy = del.busy || exp.busy;
  const error = del.error ?? exp.error;

  const removeSelected = async () => {
    if (!ids.length || busy) return;
    if (!window.confirm(
      `确定删除选中的 ${ids.length} 条链路？\n链路本身、它的 span、评分与标注会一起删除，不可恢复。`,
    )) return;
    const job = await del.run({ action: 'trace_delete', trace_ids: ids });
    if (!job || job.status === 'failed') return; // 失败原因由 error 就地展示
    toast(job.status === 'partial'
      ? `已删除 ${job.done} 条，${job.failed} 条未删除：${job.error ?? ''}`
      : `已删除 ${job.done} 条`);
    onDeleted();
  };

  const exportSelected = async () => {
    if (!ids.length || busy) return;
    const job = await exp.run({ action: 'trace_export', trace_ids: ids });
    if (!job || job.status !== 'completed') return; // 失败原因由 error 就地展示
    toast(`已生成 ${job.done} 行 CSV${job.truncated ? '（超过 5000 行，已截断）' : ''}，开始下载…`);
    // 下载地址带当前 env/namespace 作用域（与 apiFetch 的 scope 一致），门户才知道该转发到哪个实例
    window.location.href = batchDownloadUrl(job.id);
  };

  return (
    <>
      <button
        className="btn btn-ghost h-6 px-2"
        data-testid="batch-delete"
        disabled={busy}
        title="删除选中的链路（含 span、评分、标注），不可恢复"
        onClick={removeSelected}
      >
        {del.busy ? '处理中…' : '删除'}
      </button>
      <button
        className="btn btn-ghost h-6 px-2"
        data-testid="batch-export"
        disabled={busy}
        title="把选中的链路导出成 CSV（最多 5000 行）"
        onClick={exportSelected}
      >
        {exp.busy ? '处理中…' : '导出 CSV'}
      </button>
      {error ? (
        <span className="min-w-0 truncate text-note text-bad" data-testid="batch-error" role="alert" title={error}>
          {error}
        </span>
      ) : null}
    </>
  );
}
