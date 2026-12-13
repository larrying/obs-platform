/**
 * 复制文本到剪贴板：优先 Clipboard API，失败时退回 textarea + execCommand。
 *
 * 为什么需要回退：平台常以 `http://<内网 IP>:18700` 访问，不是 secure context，
 * `navigator.clipboard` 要么不存在，要么 writeText 直接被拒；此时 execCommand('copy')
 * 在用户点击手势里仍然可用。调用方只关心成功/失败，不再各自写一套判断。
 */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;

  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 权限被拒 / 文档失焦：继续走 execCommand 回退。
    }
  }

  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  // 不能用 display:none / visibility:hidden：那样 select() 选不中，execCommand 复制为空。
  ta.style.cssText = 'position:fixed;top:0;left:-9999px;width:1px;height:1px;opacity:0;';
  document.body.appendChild(ta);

  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const sel = document.getSelection();
  const saved: Range[] = [];
  if (sel) {
    for (let i = 0; i < sel.rangeCount; i++) saved.push(sel.getRangeAt(i).cloneRange());
  }

  ta.select();
  ta.setSelectionRange(0, text.length);

  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }

  ta.remove();
  if (sel) {
    sel.removeAllRanges();
    saved.forEach(r => sel.addRange(r));
  }
  active?.focus();
  return ok;
}
