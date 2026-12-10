// 标签的读取状态（B2）。两种用法：
//   useTagBatch —— 一屏对象一起读（链路表的「标签」列，一个请求填满一列）
//   useObjectTags —— 单个对象的读写（TagEditor，改完就用回包的新列表）
import { useCallback, useEffect, useState } from 'react';
import { addTag, listTags, removeTag, type TagTarget } from './tagsApi';

export function errTextOf(e: unknown): string {
  return String((e as Error)?.message ?? e);
}

/**
 * 批量读一屏对象的标签。ids 集合不变就不重拉：Key 用拼好的字符串，
 * 调用方每渲染一次都会传新的数组（内容相同），用数组本身做依赖会无限重拉。
 */
export function useTagBatch(target: TagTarget, ids: string[]): Record<string, string[]> {
  const key = ids.join(',');
  const [items, setItems] = useState<Record<string, string[]>>({});

  useEffect(() => {
    const list = key ? key.split(',') : [];
    if (!list.length) {
      setItems({});
      return;
    }
    let alive = true;
    listTags(target, list)
      .then(next => { if (alive) setItems(next); })
      // 标签是增强信息：拉不到就显示「—」，不能把链路表打成错误态。
      .catch(() => { if (alive) setItems({}); });
    return () => { alive = false; };
  }, [target, key]);

  return items;
}

/** 单个对象的标签读写。add / remove 用后端回包替换本地列表，避免多一次往返。 */
export function useObjectTags(target: TagTarget, id: string) {
  const [tags, setTags] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    setTags([]);
    listTags(target, [id])
      .then(items => { if (alive) setTags(items[id] ?? []); })
      .catch(e => { if (alive) setError(errTextOf(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [target, id]);

  const add = useCallback(async (tag: string) => {
    setTags(await addTag(target, id, tag));
  }, [target, id]);

  const remove = useCallback(async (tag: string) => {
    setTags(await removeTag(target, id, tag));
  }, [target, id]);

  return { tags, loading, error, add, remove };
}
