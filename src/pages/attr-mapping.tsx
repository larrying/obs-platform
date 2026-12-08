// AI 可观测 › 属性映射（对齐 SigNoz AI Observability › Attribute Mapping + Test）。
//
// 各团队 LLM 埋点字段五花八门，摄入侧的硬编码方言别名（Phoenix / Langfuse / gen_ai.*）
// 只覆盖了主流 SDK。这一页让用户自己维护「属性 → 平台统一字段」，并且能拿一条 span
// 的属性当场试映射，看到哪些字段被填上、哪条属性提供了值。
//
// 硬约束：映射只影响展示与统计口径，不篡改 span 的原始属性，也不改变摄入解析结果。
import { useEffect, useMemo, useState } from 'react';
import { SemanticFlow } from '../components/SemanticFlow';
import { GroupList } from '../components/attr-mapping/GroupList';
import { RulesTable } from '../components/attr-mapping/RulesTable';
import { TestPanel } from '../components/attr-mapping/TestPanel';
import { attrMappingApi, messageOf } from '../components/attr-mapping/api';
import type { MappingGroup, MappingRule } from '../components/attr-mapping/types';
import { MAX_GROUPS, MAX_RULES_PER_GROUP } from '../components/attr-mapping/types';
import { Pill, SkeletonRows, TabRow, TitleRow, toast } from '../ui';

// 还没落盘的新组用本地 id：选中/删除都靠它，保存后换成后端生成的 id
let localSeq = 0;
const newLocalId = () => `local-group-${++localSeq}`;

const blankRule = (): MappingRule => ({ source: '', target: '', transform: '', fallback: '' });

// 导出：主会话在路由表里挂 /attr-mapping
export default function AttrMapping() {
  const [groups, setGroups] = useState<MappingGroup[]>([]);
  const [targets, setTargets] = useState<string[]>([]);
  const [selectedId, setSelectedId] = useState('');
  // 上一次读回/保存的快照：只用来判断"有没有未保存的改动"
  const [savedSnapshot, setSavedSnapshot] = useState('[]');
  const [tab, setTab] = useState('editor');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    attrMappingApi.load()
      .then(doc => {
        if (!alive) return;
        const list = (doc.groups ?? []).map(g => ({ ...g, rules: g.rules ?? [] }));
        setGroups(list);
        setTargets(doc.targets ?? []);
        setSelectedId(prev => (list.some(g => g.id === prev) ? prev : list[0]?.id ?? ''));
        setSavedSnapshot(JSON.stringify(list));
        setError('');
      })
      .catch(e => { if (alive) setError('读取映射失败：' + messageOf(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [reload]);

  const dirty = useMemo(() => JSON.stringify(groups) !== savedSnapshot, [groups, savedSnapshot]);
  const selected = groups.find(g => g.id === selectedId) ?? null;

  const patchGroup = (id: string, patch: Partial<MappingGroup>) => {
    setGroups(gs => gs.map(g => (g.id === id ? { ...g, ...patch } : g)));
  };

  const addGroup = () => {
    const group: MappingGroup = { id: newLocalId(), name: `映射组 ${groups.length + 1}`, enabled: true, rules: [blankRule()] };
    setGroups(gs => [...gs, group]);
    setSelectedId(group.id);
  };

  const deleteGroup = (id: string) => {
    const rest = groups.filter(g => g.id !== id);
    setGroups(rest);
    if (selectedId === id) setSelectedId(rest[0]?.id ?? '');
  };

  const patchRule = (index: number, patch: Partial<MappingRule>) => {
    if (!selected) return;
    const rules = selected.rules.map((r, i) => (i === index ? { ...r, ...patch } : r));
    patchGroup(selected.id, { rules });
  };

  const addRule = () => {
    if (!selected) return;
    patchGroup(selected.id, { rules: [...selected.rules, blankRule()] });
  };

  const deleteRule = (index: number) => {
    if (!selected) return;
    patchGroup(selected.id, { rules: selected.rules.filter((_, i) => i !== index) });
  };

  const save = async () => {
    setError('');
    // 点了「添加规则」又没填的空行保存时丢掉，不当错误（与话题规则页一致）
    const payload = groups.map(g => ({ ...g, rules: g.rules.filter(r => r.source.trim() || r.target.trim()) }));
    setSaving(true);
    try {
      // 校验交给后端：它的报错已经指到「哪一组、第几条、错在哪」，页面原样显示
      const doc = await attrMappingApi.save(payload);
      const list = (doc.groups ?? []).map(g => ({ ...g, rules: g.rules ?? [] }));
      setGroups(list);
      setSavedSnapshot(JSON.stringify(list));
      setSelectedId(prev => (list.some(g => g.id === prev) ? prev : list[0]?.id ?? ''));
      toast(`已保存 ${list.length} 个映射组`);
    } catch (e) {
      setError('保存失败：' + messageOf(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="page" data-testid="am-page">
      <TitleRow
        title="属性映射"
        crumb="AI 可观测"
        actions={<>
          {dirty && !loading && <Pill state="warn">有未保存的修改</Pill>}
          <button className="btn btn-primary" data-testid="am-save" onClick={save} disabled={saving || loading}>
            {saving ? '保存中…' : '保存'}
          </button>
        </>}
      />
      <SemanticFlow current="mapping" />
      <TabRow tabs={[['editor', '映射配置'], ['test', '测试']]} value={tab} onChange={setTab} />

      <div className="pad fill" style={{ overflow: 'auto' }}>
        {error && (
          <div
            data-testid="am-error"
            role="alert"
            style={{
              marginBottom: 10, padding: '8px 10px', borderRadius: 'var(--r)', fontSize: 12.5,
              border: '1px solid var(--bad-line)', background: 'var(--bad-bg)', color: 'var(--bad-text)',
            }}>
            {error}
            <button className="btn btn-ghost" style={{ height: 22, marginLeft: 8, padding: '0 6px', fontSize: 11.5 }}
              onClick={() => { setError(''); setReload(n => n + 1); }}>
              重新读取
            </button>
          </div>
        )}

        {loading ? (
          <SkeletonRows n={4} />
        ) : tab === 'editor' ? (
          <>
            <div className="row" style={{ gap: 12, alignItems: 'flex-start' }}>
              <GroupList
                groups={groups}
                selectedId={selectedId}
                maxGroups={MAX_GROUPS}
                onSelect={setSelectedId}
                onAdd={addGroup}
                onPatch={patchGroup}
                onDelete={deleteGroup}
              />
              <RulesTable
                group={selected}
                targets={targets}
                maxRules={MAX_RULES_PER_GROUP}
                onPatchRule={patchRule}
                onAddRule={addRule}
                onDeleteRule={deleteRule}
              />
            </div>
            <ul className="notelist" style={{ marginTop: 12 }}>
              <li>映射只影响展示与统计口径（模型 / 供应商 / token / 成本等归一化视图），不篡改 span 的原始属性。</li>
              <li>组顺序即优先级：先命中的规则占住目标字段，后面的规则不再覆盖它 —— 具体的组放上面，通用兜底组放下面。</li>
              <li>「备用属性」是第二个来源键：主属性缺失（或只有空白）时才用它，不会凭空造出常量值。</li>
              <li>一条规则只做一个转换：lower 只转小写、trim 只去首尾空白，不会顺带做另一件。只有空白的属性值按「没值」处理。</li>
              <li>组内一个目标字段只能映射一次；停用的组保留配置但不参与映射。</li>
              <li>摄入侧内置的方言别名（Phoenix / Langfuse / gen_ai.*）保持原样，本页是叠加在其之上的口径配置。</li>
            </ul>
          </>
        ) : (
          <TestPanel groups={groups} onError={setError} onClearError={() => setError('')} />
        )}
      </div>
    </div>
  );
}
