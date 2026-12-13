// 堆栈块：错误详情里「点进去第一眼要看的那段栈」。
//
// 栈只有一个来源：上报到 span 的属性（server/internal/api/exceptions.go:stackOf 只认
// exception.stacktrace / error.stack / stack / stacktrace）。后端没拿到就直说没上报，
// 前端不合成、不猜。
import { useState } from 'react';
import { toast } from '../../ui';
import { copyText } from '../../lib/clipboard';

/** 折叠时先露 8 行：调用栈的前几帧足够看出是哪个服务/哪类失败。 */
const FOLD_LINES = 8;

export function ErrorStack({ stack, fold = FOLD_LINES, emptyHint }: {
  stack?: string;
  fold?: number;
  emptyHint?: string;
}) {
  const [open, setOpen] = useState(false);
  const text = (stack ?? '').replace(/\s+$/, '');

  if (!text) {
    return (
      <div style={{ fontSize: 12, lineHeight: 1.6 }}>
        <span data-testid="error-stack-empty" style={{ color: 'var(--warn)', fontWeight: 600 }}>该错误没有上报 stacktrace</span>
        <div className="dim" style={{ fontSize: 11.5, marginTop: 2 }}>
          {emptyHint ?? '上报的 span 里没有 exception.stacktrace / error.stack 属性；下面用失败属性与关联链路代替栈'}
        </div>
      </div>
    );
  }

  const lines = text.split('\n');
  const shown = open ? lines : lines.slice(0, fold);
  return (
    <div>
      <pre className="err-stack mono" data-testid="error-stack">{shown.join('\n')}</pre>
      <div className="row" style={{ gap: 10, marginTop: 4 }}>
        {lines.length > fold && (
          <button className="linkbtn" style={{ height: 22, fontSize: 11.5 }} data-testid="error-stack-toggle"
            onClick={() => setOpen(o => !o)}>
            {open ? '收起' : `展开全部 ${lines.length} 行`}
          </button>
        )}
        <button className="linkbtn" style={{ height: 22, fontSize: 11.5 }}
          onClick={() => { void copyText(text).then(ok => toast(ok ? '已复制栈' : '复制失败：请手动选中堆栈')); }}>复制栈</button>
        {lines.length > fold && !open && <span className="dim" style={{ fontSize: 11 }}>共 {lines.length} 行</span>}
      </div>
    </div>
  );
}
