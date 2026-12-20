// 文件夹（B3）：Prompt / 数据集 两棵小树的窄栏 + 右侧列表的布局。
//
// 树只有两层（一级 + 二级），所以没有展开/收起：两层全展开时 100 个上限以内
// 一屏就能扫完，多一层交互反而更难找。删文件夹只删树，条目回「未归类」。
//
// 视觉参考 Langfuse 的 folder key：文件夹是一行带 Folder 图标的链接，路径用
// Home 面包屑表达；行内只留一个「⋯」菜单，不再把「+ 改 删」三个小按钮常驻在
// 每一行（那是上一版左栏显得碎、挤、像调试面板的主要原因）。

import { Fragment, useEffect, useState, type ReactNode } from 'react';
import {
  Folder, FolderOpen, FolderPlus, FolderTree as FolderTreeIcon, Home, Inbox,
  MoreHorizontal, Pencil, Plus, RefreshCw, Trash2,
} from 'lucide-react';
import {
  FOLDER_NONE, type FolderKind, type FolderNode, type FolderSel, type FolderState,
} from './folders';

export function FolderLayout({ pane, children }: { pane: ReactNode; children: ReactNode }) {
  return (
    <div className="fd-layout">
      <div className="fd-pane-col">{pane}</div>
      <div style={{ flex: 1, minWidth: 0 }}>{children}</div>
    </div>
  );
}

function TreeButton({ label, title, testid, level, active, count, icon, onClick }: {
  label: string; title?: string; testid: string; level: number; active: boolean; count: number;
  icon: ReactNode; onClick: () => void;
}) {
  return (
    <button className={`fd-row-main${level > 0 ? ' is-child' : ''}${active ? ' on' : ''}`}
      data-testid={testid} title={title ?? label} onClick={onClick}>
      <span className="fd-ico" aria-hidden>{icon}</span>
      <span className="fd-name">{label}</span>
      <span className="fd-count" title={level === 0 && label !== '未归类' ? '含子文件夹' : undefined}>{count}</span>
    </button>
  );
}

/** 用当前选中的文件夹生成路径：全部 / 一级 / 二级。 */
function FolderCrumb({ state, sel, onSelect }: {
  state: Record<FolderKind, FolderState>;
  sel: FolderSel | null;
  onSelect: (sel: FolderSel | null) => void;
}) {
  let path: FolderNode[] = [];
  if (sel) {
    if (sel.id === FOLDER_NONE) {
      path = [{ id: FOLDER_NONE, name: '未归类' }];
    } else {
      const byId = new Map(state[sel.kind].folders.map(f => [f.id, f]));
      let cur = byId.get(sel.id);
      const chain: FolderNode[] = [];
      while (cur && chain.length < 20) {
        chain.unshift(cur);
        cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
      }
      path = chain;
    }
  }

  return (
    <div className="fd-crumb" title={path.length ? ['全部', ...path.map(f => f.name)].join(' / ') : '全部文件夹'}>
      <button className={`fd-crumb-home${sel ? '' : ' on'}`} title="显示全部" onClick={() => onSelect(null)}>
        <Home size={11} aria-hidden />
        <span>全部</span>
      </button>
      {path.map((f, i) => (
        <Fragment key={`${f.id}-${i}`}>
          <span className="fd-crumb-sep" aria-hidden>/</span>
          <button className={i === path.length - 1 ? 'on' : ''} title={f.name}
            onClick={() => onSelect({ kind: sel!.kind, id: f.id })}>{f.name}</button>
        </Fragment>
      ))}
    </div>
  );
}

function FolderTree({ kind, label, state, keys, sel, busy, onSelect, onSave }: {
  kind: FolderKind;
  label: string;
  state: FolderState;
  keys: string[];
  sel: FolderSel | null;
  busy: boolean;
  onSelect: (sel: FolderSel) => void;
  onSave: (kind: FolderKind, folders: FolderNode[]) => void;
}) {
  const folders = state.folders;
  const [menu, setMenu] = useState('');
  const assignOf = (key: string) => state.assign[key] ?? '';
  const known = (id: string) => folders.some(f => f.id === id);
  const countOwn = (id: string) => keys.filter(k => assignOf(k) === id).length;
  // 父节点的数字含子节点：树上「客服 7」应当是点开后的条数
  const countTree = (id: string) => countOwn(id) + folders.filter(f => f.parent_id === id).reduce((n, f) => n + countOwn(f.id), 0);
  const countLoose = () => keys.filter(k => !known(assignOf(k))).length;
  const active = (id: string) => sel?.kind === kind && sel.id === id;

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el?.closest('.fd-menu') && !el?.closest('.fd-more')) setMenu('');
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(''); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  const addFolder = (parent?: FolderNode) => {
    setMenu('');
    const name = prompt(parent ? `在「${parent.name}」下新建二级文件夹` : `新建${label}一级文件夹`)?.trim();
    if (!name) return;
    const next: FolderNode = parent ? { id: '', name, parent_id: parent.id } : { id: '', name };
    onSave(kind, [...folders, next]);
  };

  const renameFolder = (f: FolderNode) => {
    setMenu('');
    const name = prompt('重命名文件夹', f.name)?.trim();
    if (!name || name === f.name) return;
    onSave(kind, folders.map(x => (x.id === f.id ? { ...x, name } : x)));
  };

  // 删树不删条目：后端会把这一组下的归属清掉，条目回到「未归类」
  const removeFolder = (f: FolderNode) => {
    setMenu('');
    if (!confirm(`删除文件夹「${f.name}」？里面的条目会回到「未归类」，条目本身不会删。`)) return;
    onSave(kind, folders.filter(x => x.id !== f.id && x.parent_id !== f.id));
    if (sel?.kind === kind && (sel.id === f.id || folders.some(x => x.id === sel.id && x.parent_id === f.id))) {
      onSelect({ kind, id: FOLDER_NONE });
    }
  };

  const row = (f: FolderNode, level: number) => {
    const isActive = active(f.id);
    const open = menu === f.id;
    return (
      <div key={f.id} className={`fd-row${isActive ? ' on' : ''}${open ? ' menu-open' : ''}`}
        data-testid="fd-row" data-folder={f.id}>
        <TreeButton testid="fd-node" label={f.name} level={level} active={isActive}
          count={level === 0 ? countTree(f.id) : countOwn(f.id)}
          icon={isActive ? <FolderOpen size={14} /> : <Folder size={14} />}
          onClick={() => onSelect({ kind, id: f.id })} />
        <button className="fd-more" type="button" title="更多操作" aria-label={`${f.name} 的更多操作`}
          aria-haspopup="menu" aria-expanded={open}
          onClick={e => { e.stopPropagation(); setMenu(open ? '' : f.id); }}>
          <MoreHorizontal size={14} />
        </button>
        {open && (
          <div className="fd-menu" role="menu">
            {level === 0 && (
              <button type="button" role="menuitem" data-testid="fd-new-child" onClick={() => addFolder(f)}>
                <FolderPlus size={13} aria-hidden />新建子文件夹
              </button>
            )}
            <button type="button" role="menuitem" data-testid="fd-rename" onClick={() => renameFolder(f)}>
              <Pencil size={13} aria-hidden />重命名
            </button>
            <button type="button" role="menuitem" data-testid="fd-delete" className="danger" onClick={() => removeFolder(f)}>
              <Trash2 size={13} aria-hidden />删除文件夹
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div data-testid="fd-tree" data-kind={kind} className="fd-sec">
      {/* 段标题：名字不换行、不收缩，+ 固定靠右 —— 两棵树之间不会挤到同一行 */}
      <div className="fd-sec-head">
        <span className="fd-sec-title">{label}</span>
        <span className="fd-sec-line" aria-hidden />
        <button className="fd-iconbtn" type="button" data-testid="fd-new" disabled={busy}
          title={`新建${label}一级文件夹`} aria-label={`新建${label}一级文件夹`} onClick={() => addFolder()}>
          <Plus size={14} />
        </button>
      </div>
      {countLoose() > 0 && (
        <TreeButton testid="fd-node" label="未归类" level={0} active={active(FOLDER_NONE)} count={countLoose()}
          icon={<Inbox size={14} />} onClick={() => onSelect({ kind, id: FOLDER_NONE })} />
      )}
      {folders.filter(f => !f.parent_id).map(top => (
        <div key={top.id}>
          {row(top, 0)}
          {folders.some(f => f.parent_id === top.id) && (
            <div className="fd-kids">
              {folders.filter(f => f.parent_id === top.id).map(kid => row(kid, 1))}
            </div>
          )}
        </div>
      ))}
      {folders.length === 0 && (
        <div className="fd-empty">
          <FolderPlus size={13} aria-hidden />
          <span>暂无文件夹</span>
        </div>
      )}
      {busy && <div className="fd-busy">保存中…</div>}
    </div>
  );
}

/** 窄栏：两棵树 + 面包屑 + 刷新。选中项由页面持有（进 URL 的 ?folder=），这里只报事件。 */
export function FolderPane({ state, sel, items, busy, err, onSelect, onSave, onReload, visibleKind }: {
  state: Record<FolderKind, FolderState>;
  sel: FolderSel | null;
  items: Record<FolderKind, string[]>;
  busy: boolean;
  err: string;
  onSelect: (sel: FolderSel | null) => void;
  onSave: (kind: FolderKind, folders: FolderNode[]) => void;
  onReload: () => void;
  visibleKind?: FolderKind;
}) {
  const shownSel = visibleKind && sel?.kind !== visibleKind ? null : sel;
  return (
    <div className="card fd-pane" data-testid="fd-pane">
      <div className="fd-head">
        <span className="fd-head-title"><FolderTreeIcon size={14} aria-hidden />文件夹</span>
        <span className="spacer" />
        <button className="fd-iconbtn" type="button" title="刷新文件夹" aria-label="刷新文件夹"
          disabled={busy} onClick={onReload}>
          <RefreshCw size={13} className={busy ? 'fd-spin' : undefined} />
        </button>
      </div>
      <FolderCrumb state={state} sel={shownSel} onSelect={onSelect} />
      <div className="fd-body">
        {(!visibleKind || visibleKind === 'prompts') && (
          <FolderTree kind="prompts" label="Prompt" state={state.prompts} keys={items.prompts}
            sel={sel} busy={busy} onSelect={onSelect} onSave={onSave} />
        )}
        {(!visibleKind || visibleKind === 'datasets') && (
          <FolderTree kind="datasets" label="数据集" state={state.datasets} keys={items.datasets}
            sel={sel} busy={busy} onSelect={onSelect} onSave={onSave} />
        )}
      </div>
      {err && <div className="fd-err">{err}</div>}
    </div>
  );
}
