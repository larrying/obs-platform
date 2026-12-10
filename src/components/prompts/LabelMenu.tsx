import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { toast } from '../../ui';
import { hasLabel } from './labels';

const UNREGISTERED_HINT = '未注册版本：只统计到使用量、没有保存正文，不能作为 label 目标（后端会 404）';
const MENU_W = 240;

// 菜单挂在表格行里，会吃到 `.row-actions button`（主色 / 12px / 无内边距）那条规则，
// 把菜单项拉回 .menu-item 的观感。
const ITEM_STYLE: CSSProperties = { color: 'var(--t1)', padding: '0 10px', border: 0, background: 'none', fontSize: 13 };

/**
 * 一行的 label 操作入口。label 只有一种写操作：POST /prompts {name, set_label, version}
 * —— 移动指针、不新建版本。所以这里能做的就是「让某个 label 指向这一版」。
 *
 * 「清除该 label」在后端没有对应接口（set_label 只能写入；不带 set_label 的整版 POST 会连
 * body/model/created_ms 一起重写，等于用错的方式改数据）。所以它不伪造删除请求：点一下说明
 * 唯一可行的表达方式 —— 把 label 指向别的版本，本版自然就不再是那个 label。
 */
export function LabelMenu({ name, version, labels, registered, onSet }: {
  name: string;
  version: string;
  labels: string[];
  registered: boolean;
  onSet: (label: string) => Promise<boolean>;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  // 表格容器是 overflow:auto，下拉框若用绝对定位会被裁掉；position:fixed + 按钮位置
  // 定位（仓库里 Modal/Drawer 也是 fixed 覆盖层，不另做 portal）
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [custom, setCustom] = useState('');
  const [busy, setBusy] = useState(false);

  const close = () => { setAnchor(null); setCustomOpen(false); setCustom(''); };

  useEffect(() => {
    if (!anchor) return;
    // 位置是打开那一刻算出来的：滚动/改窗口大小后就不再对准按钮，直接关掉
    const onMove = () => close();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
      window.removeEventListener('keydown', onKey);
    };
  }, [anchor]);

  const openMenu = () => {
    const r = trigger.current?.getBoundingClientRect();
    if (!r) return;
    setAnchor({ left: Math.max(8, r.right - MENU_W), top: Math.round(r.bottom) + 4 });
    // 行操作平时是半透明的（.row-actions opacity .45，靠 hover/focus-within 恢复到 1）；
    // 浏览器差异下点击不一定给按钮焦点，这里显式聚焦，否则菜单会跟着变成半透明
    trigger.current?.focus();
  };

  const set = async (label: string) => {
    setBusy(true);
    try {
      if (await onSet(label)) close();
    } finally { setBusy(false); }
  };

  const applyCustom = () => {
    const label = custom.trim();
    if (!label) { toast('先填一个 label 名（如 staging / canary）'); return; }
    if (/\s/.test(label)) { toast('label 不能含空格'); return; }
    if (hasLabel(labels, label)) { toast(`这一版已经是 ${label}`); return; }
    void set(label);
  };

  const pointAt = (label: string, text: string, testid?: string) => {
    const on = hasLabel(labels, label);
    const off = busy || !registered || on;
    return (
      <button className="menu-item" data-testid={testid} disabled={off}
        style={{ ...ITEM_STYLE, opacity: off ? 0.5 : 1 }}
        title={!registered ? UNREGISTERED_HINT : on ? `这一版已经是 ${label}` : `把 ${label} 指向 ${version}`}
        onClick={() => void set(label)}>{text}</button>
    );
  };

  return (
    <>
      <button className="btn btn-ghost" ref={trigger} data-testid="pl-label-menu"
        title={`${name} ${version} 的 label 操作`} onClick={() => (anchor ? close() : openMenu())}>label ▾</button>
      {anchor && (
        <>
          <div style={{ position: 'fixed', inset: 0, zIndex: 50 }} onClick={close} />
          <div className="menu" style={{ position: 'fixed', left: anchor.left, top: anchor.top, right: 'auto', minWidth: MENU_W }}>
            <div className="menu-label">{`把 label 指向 ${version}`}</div>
            {pointAt('production', '设为 production', 'pl-label-set')}
            {pointAt('latest', '设为 latest')}
            {customOpen ? (
              <div style={{ padding: '2px 8px 8px' }}>
                <input className="input" autoFocus style={{ width: '100%', height: 26 }} data-testid="pl-label-custom"
                  placeholder="自定义 label，如 staging" value={custom}
                  onChange={e => setCustom(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') applyCustom(); }} />
                <button className="btn btn-primary" style={{ height: 24, marginTop: 6, width: '100%' }}
                  disabled={busy || !registered} onClick={applyCustom}>确定</button>
              </div>
            ) : (
              <button className="menu-item" disabled={busy || !registered}
                style={{ ...ITEM_STYLE, opacity: busy || !registered ? 0.5 : 1 }}
                title={registered ? '自己起一个环境名' : UNREGISTERED_HINT}
                onClick={() => setCustomOpen(true)}>设置自定义 label…</button>
            )}
            {labels.length > 0 && <div className="menu-sep" />}
            {labels.map(l => (
              <button key={l} className="menu-item" data-testid="pl-label-clear"
                style={{ ...ITEM_STYLE, color: 'var(--t3)' }}
                title={`后端没有摘除 label 的接口：把 ${l} 指向别的版本即可让本版不再是 ${l}`}
                onClick={() => toast(`没有摘除 label 的接口：把 ${l} 指向别的版本，本版就不再是 ${l}`)}>{`清除 ${l}`}</button>
            ))}
            <div className="menu-foot">label 是环境指针：一个 label 只指向一个版本，SDK 按 label 取版本</div>
          </div>
        </>
      )}
    </>
  );
}
