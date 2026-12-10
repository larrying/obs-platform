// 文件夹（B3）：Prompt / 数据集 左侧窄栏里的一棵两层的树。
//
// URL 里只放一个 ?folder=，值形如 `prompts:fd_1` / `datasets:fd_2` / `prompts:__none__`
// （「未归类」）。kind 编码在同一个参数里：两棵树共用一个筛选，点数据集节点就不必
// 再额外记一个参数。

export type FolderKind = 'prompts' | 'datasets';

/** 一种文件夹：id 由后端分配（新建时传空串），parent_id 为空即一级 */
export type FolderNode = { id: string; name: string; parent_id?: string };

/** GET/POST /folders 的回包：树 + 「条目键 → folderId」的归属 */
export type FolderState = { kind?: string; folders: FolderNode[]; assign: Record<string, string> };

export type FolderSel = { kind: FolderKind; id: string };

/** 「未归类」不是真的文件夹，用一个固定 id 占位，免得再传一个布尔参数 */
export const FOLDER_NONE = '__none__';

export const EMPTY_FOLDER_STATE: FolderState = { folders: [], assign: {} };

export function folderParam(sel: FolderSel | null): string {
  return sel ? `${sel.kind}:${sel.id}` : '';
}

export function parseFolderParam(raw: string): FolderSel | null {
  const sep = raw.indexOf(':');
  if (sep <= 0) return null;
  const kind = raw.slice(0, sep);
  const id = raw.slice(sep + 1);
  if ((kind !== 'prompts' && kind !== 'datasets') || !id) return null;
  return { kind, id };
}

/** 选中一级文件夹时连它的二级一起看：树上的父节点本来就代表整组 */
export function folderScope(folders: FolderNode[], id: string): Set<string> {
  const scope = new Set<string>([id]);
  for (const f of folders) if (f.parent_id === id) scope.add(f.id);
  return scope;
}

/**
 * 一条条目是否落在当前选中的节点下。没选节点时一律显示；
 * 归属指向已删除的文件夹（后端会清理，但旧响应可能带过来）按「未归类」算，
 * 否则那条会在任何节点下都看不见。
 */
export function matchFolder(
  assign: Record<string, string>, folders: FolderNode[], sel: FolderSel | null, key: string,
): boolean {
  if (!sel) return true;
  const assigned = assign[key] ?? '';
  const known = folders.some(f => f.id === assigned);
  if (sel.id === FOLDER_NONE) return !known;
  return known && folderScope(folders, sel.id).has(assigned);
}

/** 「归属」下拉的选项：未归类 + 一级 + 缩进的二级 */
export function folderOptions(folders: FolderNode[]): [string, string][] {
  const out: [string, string][] = [['', '未归类']];
  for (const top of folders.filter(f => !f.parent_id)) {
    out.push([top.id, top.name]);
    for (const kid of folders.filter(f => f.parent_id === top.id)) out.push([kid.id, `　${kid.name}`]);
  }
  return out;
}
