// 模型定义（对齐 Langfuse Models）：每条定义 = 匹配模式（模型名前缀）+ 计价单位
// + 输入/输出/cache_read 单价 + 可选的价格分档。保存仍走 POST /api/v1/prices
// （整份文档替换），所以编辑/删除/新建都是"改完整份再提交"，运行中的成本计算立刻生效。
import { useEffect, useMemo, useState } from 'react';
import { errText } from '../hooks';
import { Card, Empty, ErrorState, Kpi, PageWrap, Pill, SkeletonRows, TitleRow, toast } from '../ui';
import { modelApi, type ModelDefinition, type ModelDocument } from '../components/models/modelApi';
import { draftFrom, draftToDefinition, draftProblem, ModelEditor, type ModelDraft } from '../components/models/ModelEditor';
import { ModelMatcher } from '../components/models/ModelMatcher';

const fmt = (v: number | undefined) => (v === undefined ? '—' : `$${v}`);

// 一条定义的全部单价里最能代表"贵不贵"的那个：有分档就用最后一档的输出价。
const peakOutput = (d: ModelDefinition): number => {
  const tiers = d.tiers ?? [];
  return tiers.length > 0 ? tiers[tiers.length - 1].output : d.output;
};

export default function ModelsPage() {
  const [defs, setDefs] = useState<ModelDocument>({});
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [draft, setDraft] = useState<ModelDraft | null>(null);
  // 编辑时的原始 key：改了匹配模式就是"删旧建新"，整份文档替换时必须一起处理
  const [original, setOriginal] = useState('');
  const [saving, setSaving] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr('');
    modelApi.load()
      .then(r => { if (alive) setDefs(r.models ?? {}); })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [tick]);

  const names = useMemo(() => Object.keys(defs).sort((a, b) => a.localeCompare(b, 'zh-CN')), [defs]);
  const tiered = names.filter(n => (defs[n].tiers ?? []).length > 0).length;
  const cheapest = names.slice().sort((a, b) => defs[a].output - defs[b].output)[0];

  const submit = async (next: ModelDocument, okMsg: string) => {
    setSaving(true);
    try {
      const res = await modelApi.save(next);
      // 回包是后端归一后的整份文档（单位补全、档位排序），以后端为准
      setDefs(res.models ?? next);
      toast(okMsg);
      return true;
    } catch (e) {
      toast('保存失败：' + errText(e));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const saveDraft = async () => {
    if (!draft) return;
    const problem = draftProblem(draft);
    if (problem) { toast(problem); return; }
    const name = draft.name.trim();
    if (original === '' && defs[name]) {
      if (!window.confirm(`已存在定义「${name}」，覆盖它？`)) return;
    }
    const next: ModelDocument = { ...defs };
    if (original && original !== name) delete next[original];
    next[name] = draftToDefinition(draft);
    if (await submit(next, `已保存 ${name}`)) {
      setDraft(null);
      setOriginal('');
    }
  };

  const remove = async (name: string) => {
    if (!window.confirm(`删除模型定义「${name}」？删除后这些调用会落到更短的前缀或 default 价。`)) return;
    const next: ModelDocument = { ...defs };
    delete next[name];
    await submit(next, `已删除 ${name}`);
  };

  return (
    <PageWrap>
      <div data-testid="models-page">
        <TitleRow
          title="模型定义"
          actions={<button className="btn btn-primary" data-testid="models-new"
            onClick={() => { setOriginal(''); setDraft(draftFrom('')); }}>+ 新建定义</button>}
        />
        <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
          <div className="kpis" style={{ marginBottom: 10 }}>
            <Kpi label="定义数" value={names.length} foot="整份文档替换保存" />
            <Kpi label="含分档" value={tiered} foot="按总 token 选档" />
            <Kpi label="最便宜" value={cheapest ?? '—'} foot={cheapest ? `${fmt(defs[cheapest].output)}/1M 输出` : ''} />
          </div>

          <div style={{ marginBottom: 10 }}>
            <Card title="模型定义" sub="匹配模式即模型名前缀（最长前缀命中）· 保存后立即影响成本计算"
              right={<button className="btn btn-ghost" data-testid="models-refresh" onClick={() => setTick(t => t + 1)}>刷新</button>}>
              {err ? <ErrorState msg={err} onRetry={() => setTick(t => t + 1)} />
                : loading ? <SkeletonRows n={4} />
                  : names.length === 0 ? (
                    <Empty main="还没有模型定义"
                      why="没有定义时所有调用都按 0 计费；至少建一条 default 兜底"
                      action={<button className="btn" onClick={() => { setOriginal(''); setDraft(draftFrom('default')); }}>新建 default</button>} />
                  ) : (
                    <div className="tbl-wrap">
                      <table className="tbl dense">
                        <thead>
                          <tr>
                            <th>匹配模式</th>
                            <th>单位</th>
                            <th className="num">输入 $/1M</th>
                            <th className="num">输出 $/1M</th>
                            <th className="num">cache read $/1M</th>
                            <th className="num">分档</th>
                            <th className="actions-col" />
                          </tr>
                        </thead>
                        <tbody>
                          {names.map(name => {
                            const def = defs[name];
                            const tiers = def.tiers ?? [];
                            return (
                              <tr key={name} data-testid={`models-row-${name}`}>
                                <td className="mono">{name}</td>
                                <td className="dim">{def.unit || 'per_1m_tokens'}</td>
                                <td className="num tnum">{fmt(def.input)}</td>
                                <td className="num tnum">{fmt(def.output)}</td>
                                <td className="num tnum">{def.cache_read ? fmt(def.cache_read) : '—'}</td>
                                <td className="num">
                                  {tiers.length === 0
                                    ? <span className="dim">不分档</span>
                                    : <span title={tiers.map(t => `${t.up_to_tokens === null ? '不限' : `≤${t.up_to_tokens}`}: ${fmt(t.input)}/${fmt(t.output)}`).join('\n')}>
                                      {tiers.length} 档 · 峰值 {fmt(peakOutput(def))}
                                    </span>}
                                </td>
                                <td className="actions-col">
                                  <span className="row-actions">
                                    <button data-testid="models-edit"
                                      onClick={() => { setOriginal(name); setDraft(draftFrom(name, def)); }}>编辑</button>
                                    <button data-testid="models-delete" onClick={() => void remove(name)}>删除</button>
                                  </span>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
              <ul className="notelist">
                <li>匹配规则与入库计费完全一致：精确 → 最长前缀 → default，都没有就计 0。</li>
                <li>分档按一次调用的总 token（输入 + 输出）选：第一个「token 上限 ≥ 用量」的档生效，最后一档不设上限。</li>
                <li>cache_read 价只在调用方上报了缓存 token 时才影响成本；现在 span 只有输入/输出 token，它先作为口径记录。</li>
                <li>后端对不认识的计价单位（如 per_token）直接 400：宁可不保存，也不静默按百万倍算错钱。</li>
              </ul>
            </Card>
          </div>

          <Card title="按名称测试匹配" sub="输入实际出现的模型名，看它命中哪条定义" right={<Pill state="plain">matchPattern</Pill>}>
            <ModelMatcher />
          </Card>
        </div>
      </div>

      {draft && (
        <ModelEditor
          draft={draft}
          isNew={original === ''}
          saving={saving}
          onChange={setDraft}
          onSave={() => void saveDraft()}
          onClose={() => { setDraft(null); setOriginal(''); }}
        />
      )}
    </PageWrap>
  );
}
