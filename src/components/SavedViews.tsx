// 保存视图：链路探索与 LLM 链路共用的下拉（搜索 / 应用 / 设默认 / 删除）
// 之前两个页面各写一份，LLM 链路那份只是个 toast 假按钮。
import { useEffect, useRef, useState } from 'react';

export interface SavedView { name: string; query: string; win: string; star?: boolean }
export const SAVED_KEY = 'obs:savedViews';

// SavedViews：Datadog 的保存视图下拉——搜索、应用、设为默认、更新、删除。
// 原来只有「保存视图」+ prompt 输入，既不能改名也不能删。
export function SavedViews({ views, current, onApply, onChange }: {
  views: SavedView[]; current: { query: string; win: string };
  onApply: (v: SavedView) => void; onChange: (next: SavedView[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => { if (!boxRef.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  const upsert = (v: SavedView) => {
    // 同名重存保留原默认标记（保存当前视图不该把默认弄丢）
    const old = views.find(x => x.name === v.name);
    if (old?.star) v = { ...v, star: true };
    const next = [...views.filter(x => x.name !== v.name), v];
    onChange(next);
  };
  const shown = views.filter(v => !filter || v.name.toLowerCase().includes(filter.toLowerCase()));

  return (
    <div className="sv" ref={boxRef}>
      <button className={'btn' + (views.length ? '' : ' btn-ghost')} onClick={() => { setOpen(o => !o); setName(''); setSaving(false); }}>
        视图{views.length ? ` ${views.length}` : ''} ▾
      </button>
      {open && (
        <div className="sv-panel">
          <div className="sv-head">
            <input className="input" placeholder="搜索视图…" value={filter} onChange={e => setFilter(e.target.value)} />
          </div>
          <div className="sv-list">
            {shown.length === 0 && <div className="sv-empty">还没有保存的视图<div className="dim">把常用查询（服务 + 状态 + 窗口）存下来，下次一键还原</div></div>}
            {shown.map(v => (
              <div key={v.name} className="sv-row" onClick={() => { onApply(v); setOpen(false); }}>
                <button className={'sv-star' + (v.star ? ' on' : '')} title={v.star ? '默认视图（进页面自动应用）' : '设为默认视图'}
                  onClick={e => { e.stopPropagation(); onChange(views.map(x => ({ ...x, star: x.name === v.name ? !v.star : x.name !== v.name && false }))); }}>
                  {v.star ? '★' : '☆'}
                </button>
                <div className="sv-main">
                  <div className="sv-name">{v.name}</div>
                  <div className="sv-q mono">{v.query || '（无条件）'} · {v.win}</div>
                </div>
                <button className="sv-del" title="删除视图"
                  onClick={e => { e.stopPropagation(); onChange(views.filter(x => x.name !== v.name)); }}>✕</button>
              </div>
            ))}
          </div>
          <div className="sv-foot">
            {!saving ? (
              <>
                <button className="btn btn-ghost" style={{ flex: 1 }} onClick={() => { setSaving(true); setName(current.query ? `${current.query} · ${current.win}` : `全部 · ${current.win}`); }}>保存当前</button>
                {views.find(v => v.query === current.query && v.win === current.win) && (
                  <button className="btn btn-ghost" onClick={() => setOpen(false)}>已是视图</button>
                )}
              </>
            ) : (
              <>
                <input className="input" autoFocus value={name} onChange={e => setName(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && name.trim()) { upsert({ name: name.trim(), query: current.query, win: current.win }); setSaving(false); setOpen(false); }
                    if (e.key === 'Escape') setSaving(false);
                  }} placeholder="视图名称" />
                <button className="btn btn-primary" disabled={!name.trim()}
                  onClick={() => { upsert({ name: name.trim(), query: current.query, win: current.win }); setSaving(false); setOpen(false); }}>保存</button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
