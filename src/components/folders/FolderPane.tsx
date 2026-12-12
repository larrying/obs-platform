// 文件夹（B3）：Prompt / 数据集 两棵小树的窄栏 + 右侧列表的布局。
//
// 树只有两层（一级 + 二级），所以没有展开/收起：两层全展开时 100 个上限以内
// 一屏就能扫完，多一层交互反而更难找。删文件夹只删树，条目回「未归类」。

import type { ReactNode } from 'react';
import {
  FOLDER_NONE, type FolderKind, type FolderNode, type FolderSel, type FolderState,
} from './folders';

export function FolderLayout({ pane, children }: { pane: ReactNode; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
      <div style={{ width: 180, flex: '0 0 180px' }}>{pane}</div>
      <div style={{ flex: 1, minWidth: 0 }}>{children}</div>
    </div>
  );
}

function TreeButton({ label, title, testid, level, active, count, onClick }: {
  label: string; title?: string; testid: string; level: number; active: boolean; count: number;
  onClick: () => void;
}) {
  return (
    <button className="btn btn-ghost" data-testid={testid} title={title}
      style={{
        flex: 1, minWidth: 0, height: 24, justifyContent: 'flex-start', gap: 4, fontSize: 12,
        paddingLeft: level > 0 ? 16 : 6, paddingRight: 4,
        background: active ? 'var(--surface-3)' : 'transparent',
        color: active ? 'var(--t1)' : 'var(--t2)', fontWeight: active ? 600 : 400,
      }}
      onClick={onClick}>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
      <span className="spacer" />
      {/* 数字不参与收缩：窄栏里名字被省略时，数字和它后面的按钮之间仍保持固定间距 */}
      <span className="dim" style={{ fontSize: 10, flex: '0 0 auto', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{count}</span>
    </button>
  );
}

function MiniButton({ label, title, testid, onClick }: { label: string; title: string; testid: string; onClick: () => void }) {
  return (
    <button className="btn btn-ghost" data-testid={testid} title={title}
      style={{ height: 20, padding: '0 4px', fontSize: 11, color: 'var(--t3)', flex: '0 0 auto', whiteSpace: 'nowrap' }} onClick={onClick}>
      {label}
    </button>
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
  const assignOf = (key: string) => state.assign[key] ?? '';
  const known = (id: string) => folders.some(f => f.id === id);
  const countOwn = (id: string) => keys.filter(k => assignOf(k) === id).length;
  // 父节点的数字含子节点：树上「客服 7」应当是点开后的条数
  const countTree = (id: string) => countOwn(id) + folders.filter(f => f.parent_id === id).reduce((n, f) => n + countOwn(f.id), 0);
  const countLoose = () => keys.filter(k => !known(assignOf(k))).length;
  const active = (id: string) => sel?.kind === kind && sel.id === id;

  const addFolder = (parent?: FolderNode) => {
    const name = prompt(parent ? `在「${parent.name}」下新建二级文件夹` : `新建${label}一级文件夹`)?.trim();
    if (!name) return;
    const next: FolderNode = parent ? { id: '', name, parent_id: parent.id } : { id: '', name };
    onSave(kind, [...folders, next]);
  };

  const renameFolder = (f: FolderNode) => {
    const name = prompt('重命名文件夹', f.name)?.trim();
    if (!name || name === f.name) return;
    onSave(kind, folders.map(x => (x.id === f.id ? { ...x, name } : x)));
  };

  // 删树不删条目：后端会把这一组下的归属清掉，条目回到「未归类」
  const removeFolder = (f: FolderNode) => {
    if (!confirm(`删除文件夹「${f.name}」？里面的条目会回到「未归类」，条目本身不会删。`)) return;
    onSave(kind, folders.filter(x => x.id !== f.id && x.parent_id !== f.id));
    if (sel?.kind === kind && (sel.id === f.id || folders.some(x => x.id === sel.id && x.parent_id === f.id))) {
      onSelect({ kind, id: FOLDER_NONE });
    }
  };

  return (
    <div data-testid="fd-tree" data-kind={kind}>
      {/* 标题行：名字不换行、不收缩，「+ 新建」固定靠右 —— 两棵树之间不会挤到同一行 */}
      <div className="row" style={{ gap: 6, padding: '2px 2px 2px 0' }}>
        <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--t3)', flex: '0 0 auto', whiteSpace: 'nowrap' }}>{label}</span>
        <span className="spacer" />
        <MiniButton testid="fd-new" label="+ 新建" title={`新建${label}一级文件夹`} onClick={() => addFolder()} />
      </div>
      <div className="row" style={{ gap: 4 }} data-testid="fd-row" data-folder={FOLDER_NONE}>
        <TreeButton testid="fd-node" label="未归类" level={0} active={active(FOLDER_NONE)} count={countLoose()}
          onClick={() => onSelect({ kind, id: FOLDER_NONE })} />
      </div>
      {folders.filter(f => !f.parent_id).map(top => (
        <div key={top.id}>
          <div className="row" style={{ gap: 4 }} data-testid="fd-row" data-folder={top.id}>
            <TreeButton testid="fd-node" label={top.name} level={0} active={active(top.id)} count={countTree(top.id)}
              onClick={() => onSelect({ kind, id: top.id })} />
            <MiniButton testid="fd-new-child" label="+" title="在这个文件夹下新建二级文件夹" onClick={() => addFolder(top)} />
            <MiniButton testid="fd-rename" label="改" title="重命名" onClick={() => renameFolder(top)} />
            <MiniButton testid="fd-delete" label="删" title="删除（条目回未归类）" onClick={() => removeFolder(top)} />
          </div>
          {folders.filter(f => f.parent_id === top.id).map(kid => (
            <div key={kid.id} className="row" style={{ gap: 4 }} data-testid="fd-row" data-folder={kid.id}>
              <TreeButton testid="fd-node" label={kid.name} level={1} active={active(kid.id)} count={countOwn(kid.id)}
                onClick={() => onSelect({ kind, id: kid.id })} />
              <MiniButton testid="fd-rename" label="改" title="重命名" onClick={() => renameFolder(kid)} />
              <MiniButton testid="fd-delete" label="删" title="删除（条目回未归类）" onClick={() => removeFolder(kid)} />
            </div>
          ))}
        </div>
      ))}
      {folders.length === 0 && (
        <div className="dim" style={{ fontSize: 11, lineHeight: 1.6, padding: '4px 6px', wordBreak: 'keep-all' }}>
          还没有文件夹 · 用 + 新建 创建一个
        </div>
      )}
      {busy && <div className="dim" style={{ fontSize: 11, padding: '0 6px' }}>保存中…</div>}
    </div>
  );
}

/** 窄栏：两棵树 + 刷新。选中项由页面持有（进 URL 的 ?folder=），这里只报事件。 */
export function FolderPane({ state, sel, items, busy, err, onSelect, onSave, onReload }: {
  state: Record<FolderKind, FolderState>;
  sel: FolderSel | null;
  items: Record<FolderKind, string[]>;
  busy: boolean;
  err: string;
  onSelect: (sel: FolderSel) => void;
  onSave: (kind: FolderKind, folders: FolderNode[]) => void;
  onReload: () => void;
}) {
  return (
    <div className="card" data-testid="fd-pane">
      <div className="card-head" style={{ height: 32, padding: '0 8px' }}>
        <span style={{ fontSize: 12, fontWeight: 600 }}>文件夹</span>
        <span className="spacer" />
        <button className="btn btn-ghost" style={{ height: 22, fontSize: 11 }} disabled={busy}
          title="刷新两棵树" onClick={onReload}>刷新</button>
      </div>
      <div style={{ padding: 6, display: 'grid', gap: 10 }}>
        <FolderTree kind="prompts" label="Prompt" state={state.prompts} keys={items.prompts}
          sel={sel} busy={busy} onSelect={onSelect} onSave={onSave} />
        <FolderTree kind="datasets" label="数据集" state={state.datasets} keys={items.datasets}
          sel={sel} busy={busy} onSelect={onSelect} onSave={onSave} />
      </div>
      {err && <div style={{ padding: '0 8px 8px', fontSize: 11, color: 'var(--bad)' }}>{err}</div>}
    </div>
  );
}
