// 文件夹（B3）的数据层：两棵树 + 归属都在这里取，页面只消费它的投影。
//
// 后端只有两个写接口，都是整份替换（POST /folders、POST /folders/assign），
// 写成功后回包就是新的整份状态，所以这里不回读——回读会让“刚建好的文件夹”
// 和“列表里的文件夹”短暂对不上。

import { useCallback, useEffect, useState } from 'react';
import { EMPTY_FOLDER_STATE, type FolderKind, type FolderNode, type FolderState } from './folders';

type FolderStateMap = Record<FolderKind, FolderState>;

const EMPTY_STATE: FolderStateMap = { prompts: EMPTY_FOLDER_STATE, datasets: EMPTY_FOLDER_STATE };

/** 打一次 JSON 接口：错误体是 {"error":"…"} 时把中文文案原样抛出去 */
async function send<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text.trim().slice(0, 200) || `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(text) as { error?: string };
      if (parsed?.error) msg = parsed.error;
    } catch { /* 非 JSON 错误体：原文已经是能给用户看的 */ }
    throw new Error(msg);
  }
  return (text.trim() ? JSON.parse(text) : {}) as T;
}

function withKind(state: FolderState, kind: FolderKind): FolderState {
  return { kind, folders: state.folders ?? [], assign: state.assign ?? {} };
}

/** 只换一棵树：避免 `{...prev, [kind]: next}` 那种计算属性写法（联合键的类型推导不直观） */
function replaceKind(state: FolderStateMap, kind: FolderKind, next: FolderState): FolderStateMap {
  return kind === 'prompts' ? { ...state, prompts: next } : { ...state, datasets: next };
}

export function useFolders() {
  const [state, setState] = useState<FolderStateMap>(EMPTY_STATE);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const reload = useCallback(async () => {
    try {
      const [prompts, datasets] = await Promise.all([
        send<FolderState>('/api/v1/folders?kind=prompts'),
        send<FolderState>('/api/v1/folders?kind=datasets'),
      ]);
      setState({ prompts: withKind(prompts, 'prompts'), datasets: withKind(datasets, 'datasets') });
      setErr('');
    } catch (e) {
      // 树取不到不该让整页报错：两棵树留空，右侧列表按「未选中文件夹」显示全部。
      setErr(String((e as Error).message ?? e));
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  /** 整份替换某一类的树（新建/重命名/删除都是它）；删掉的文件夹下的条目由后端回「未归类」 */
  const saveFolders = useCallback(async (kind: FolderKind, folders: FolderNode[]) => {
    setBusy(true);
    try {
      const next = await send<FolderState>('/api/v1/folders', { kind, folders });
      setState(prev => replaceKind(prev, kind, withKind(next, kind)));
      setErr('');
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    } finally { setBusy(false); }
  }, []);

  /** 把一个条目（prompt 名 / 数据集 id）归到某个文件夹；folderId 为空 = 回「未归类」 */
  const assignItem = useCallback(async (kind: FolderKind, key: string, folderId: string) => {
    const assign: Record<string, string> = { ...state[kind].assign };
    if (folderId) assign[key] = folderId;
    else delete assign[key];
    setBusy(true);
    try {
      const next = await send<FolderState>('/api/v1/folders/assign', { kind, assign });
      setState(prev => replaceKind(prev, kind, withKind(next, kind)));
      setErr('');
    } catch (e) {
      setErr(String((e as Error).message ?? e));
    } finally { setBusy(false); }
  }, [state]);

  return { state, busy, err, reload, saveFolders, assignItem };
}
