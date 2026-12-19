// 评分维度（Score Config）：评估器与人工评分共用的量表定义。
//
// 这一页只做一件事 —— 维护这份文档。后端只有 GET / POST 全量替换，
// 所以新建 / 编辑 / 归档 / 删除都落成「改完整份再提交」：删一个维度 = 提交时少一行。
// 保存失败时对话框不关、草稿不丢，后端 400 的中文原因就地显示。
import { useEffect, useState } from 'react';
import { errText } from '../hooks';
import { Card, Empty, ErrorState, PageWrap, SkeletonRows, TitleRow, toast } from '../ui';
import { fetchScoreConfigs, saveScoreConfigs, type ScoreConfig } from '../components/score-configs/api';
import { configOf, draftOf, draftProblem, type ScoreConfigDraft } from '../components/score-configs/model';
import { ScoreConfigDialog } from '../components/score-configs/ScoreConfigDialog';
import { ScoreConfigsTable } from '../components/score-configs/ScoreConfigsTable';

/** 正在编辑的目标：index = -1 表示新建（还没有对应的行）。 */
interface Editing {
  index: number;
  draft: ScoreConfigDraft;
}

export default function ScoreConfigs() {
  const [configs, setConfigs] = useState<ScoreConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState('');
  const [tick, setTick] = useState(0);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadErr('');
    fetchScoreConfigs()
      .then(list => { if (alive) setConfigs(list); })
      .catch(e => { if (alive) setLoadErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [tick]);

  // 整份提交：新建 / 编辑 / 归档 / 删除共用这一条路径（后端只认全量，没有单条接口）。
  const submit = async (next: ScoreConfig[], okMsg: string): Promise<boolean> => {
    setSaving(true);
    setSaveErr('');
    try {
      // 回包是后端归一后的文档（范围补全、选项去空、按 kind 收敛），以后端为准。
      setConfigs(await saveScoreConfigs(next));
      toast(okMsg);
      return true;
    } catch (e) {
      setSaveErr(errText(e));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const openNew = () => {
    setSaveErr('');
    setEditing({ index: -1, draft: draftOf() });
  };

  const openEdit = (index: number) => {
    const target = configs[index];
    if (!target) return;
    setSaveErr('');
    setEditing({ index, draft: draftOf(target) });
  };

  const saveDraft = async () => {
    if (!editing) return;
    const draft = editing.draft;
    // 本地能看出来的问题先拦在这里：非数字的 min 会变成 NaN → JSON null → 后端当成没填。
    const problem = draftProblem(draft);
    if (problem) {
      setSaveErr(problem);
      return;
    }
    const cfg = configOf(draft);
    // 新建时记创建时间（列表不展示，但这份文档也给评估器引用，留痕有用）；编辑时原样带回。
    if (editing.index < 0 && !cfg.created_ms) cfg.created_ms = Date.now();
    const next = editing.index < 0
      ? [...configs, cfg]
      : configs.map((c, i) => (i === editing.index ? cfg : c));
    const okMsg = editing.index < 0 ? `已新建评分维度「${cfg.name}」` : `已保存评分维度「${cfg.name}」`;
    if (await submit(next, okMsg)) setEditing(null);
  };

  const removeCurrent = async () => {
    if (!editing || editing.index < 0) return;
    const target = configs[editing.index];
    if (!target) return;
    if (!window.confirm(`删除评分维度「${target.name}」？引用它的评估器与历史评分不会被改写。`)) return;
    if (await submit(configs.filter((_, i) => i !== editing.index), `已删除「${target.name}」`)) setEditing(null);
  };

  // 归档开关直接落盘：一个勾选就是一次整份提交，失败时列表保持原样并提示原因。
  const toggleArchived = async (index: number, archived: boolean) => {
    const target = configs[index];
    if (!target) return;
    const next = configs.map((c, i) => (i === index ? { ...c, archived } : c));
    await submit(next, archived ? `已归档「${target.name}」` : `已取消归档「${target.name}」`);
  };

  return (
    <PageWrap>
      <div data-testid="sc-page" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <TitleRow
          title="评分维度"
          actions={<button className="btn btn-primary" data-testid="sc-new" onClick={openNew}>+ 新建维度</button>}
        />
        <div className="pad fill" style={{ flex: 1, minHeight: 0, overflow: 'auto', paddingTop: 10 }}>
          <div className="dim" style={{ fontSize: 12, marginBottom: 10 }}>
            评分维度统一管理；评估器与人工评分都引用这里的定义。
          </div>

          <Card
            title="维度定义"
            sub={configs.length > 0 ? `${configs.length} 个维度` : '还没有维度'}
            right={<button className="btn btn-ghost" data-testid="sc-refresh" onClick={() => setTick(t => t + 1)}>刷新</button>}
          >
            {loadErr ? <ErrorState msg={loadErr} onRetry={() => setTick(t => t + 1)} />
              : loading ? <SkeletonRows n={4} rowH={28} head />
                : configs.length === 0 ? (
                  <Empty
                    main="还没有评分维度"
                    why="先定义维度（例如「准确性」0 ~ 1），评估器与人工评分再引用它"
                    action={<button className="btn" onClick={openNew}>新建第一个维度</button>}
                  />
                ) : (
                  <ScoreConfigsTable
                    configs={configs}
                    onEdit={openEdit}
                    onToggleArchived={(i, archived) => void toggleArchived(i, archived)}
                  />
                )}
            <details className="dim" style={{ fontSize: 12 }}>
              <summary style={{ cursor: 'pointer' }}>规则说明</summary>
              <ul className="notelist">
                <li>保存会提交整份列表；删除一行再保存即删除该维度。</li>
                <li>数值范围留空按 0–1；分类至少 2 个选项；布尔为「是 / 否」。</li>
                <li>归档不影响引用它的评估器与历史评分。</li>
              </ul>
            </details>
          </Card>
        </div>
      </div>

      {editing && (
        <ScoreConfigDialog
          draft={editing.draft}
          isNew={editing.index < 0}
          saving={saving}
          error={saveErr}
          onChange={d => { setSaveErr(''); setEditing(cur => (cur ? { ...cur, draft: d } : cur)); }}
          onSave={() => void saveDraft()}
          onDelete={() => void removeCurrent()}
          onClose={() => { setEditing(null); setSaveErr(''); }}
        />
      )}
    </PageWrap>
  );
}
