// Prompt 行上的标签入口（B2）：target_id 用 prompt 的名称。
//
// 为什么是「按 name 打标签」而不是按版本：标签是人对这个 prompt 的归类
// （"线上值班用的""待清理"），换版本不改变归类；按版本打会让同一 prompt 的
// 标签散在各版本上，"哪些 prompt 有标签"反而查不出来。
//
// 这一行由 Prompt 列表页挂上去（src/pages/quality.tsx 的 Table cols 里加一列）：
//   { key: 'tags', label: '标签', render: r => <PromptTags name={r.name} /> }
// 页面文件不在本次改动范围内（主会话接线），所以这里只提供单元格本身。
import { TagEditor } from './TagEditor';

export function PromptTags({ name }: { name: string }) {
  return <TagEditor targetType="prompt" targetId={name} placeholder="加标签，回车" />;
}
