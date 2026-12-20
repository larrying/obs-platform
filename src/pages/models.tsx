// 模型定义（对齐 Langfuse Models）：每条定义 = 匹配模式（模型名前缀）+ 计价单位
// + 输入/输出/cache_read 单价 + 可选的价格分档。保存仍走 POST /api/v1/prices
// （整份文档替换），所以编辑/删除/新建都是"改完整份再提交"，运行中的成本计算立刻生效。
import { useEffect, useMemo, useState } from 'react';
import { errText } from '../hooks';
import { Card, Empty, ErrorState, Kpi, PageWrap, SkeletonRows, TitleRow, toast } from '../ui';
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
            <Kpi label="定义数" value={names.length} foot="生效中的计价规则" />
            <Kpi label="含分档" value={tiered} foot="按单次调用总 token" />
            <Kpi label="最便宜" value={cheapest ?? '—'} foot={cheapest ? `${fmt(defs[cheapest].output)}/1M 输出` : ''} />
          </div>

          <div style={{ marginBottom: 10 }}>
          <Card title="模型定义" sub="按模型名称匹配价格，保存后立即用于成本计算"
              right={<button className="btn btn-ghost" data-testid="models-refresh" onClick={() => setTick(t => t + 1)}>刷新</button>}>
              {err ? <ErrorState msg={err} onRetry={() => setTick(t => t + 1)} />
                : loading ? <SkeletonRows n={4} />
                  : names.length === 0 ? (
                    <Empty main="还没有模型定义"
                      why="尚未配置模型价格，所有调用成本都会记为 0。建议至少创建一条 default 作为兜底。"
                      action={<button className="btn" onClick={() => { setOriginal(''); setDraft(draftFrom('default')); }}>新建 default</button>} />
                  ) : (
                    <div className="tbl-wrap">
                      <table className="tbl dense">
                        <thead>
                          <tr>
                            <th>匹配模式</th>
                            <th>计价单位</th>
                            <th className="num">输入 $/1M</th>
                            <th className="num">输出 $/1M</th>
                            <th className="num">缓存读取 $/1M</th>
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
                                <td className="dim">{def.unit && def.unit !== 'per_1m_tokens' ? def.unit : '每百万 Token'}</td>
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
                <li>模型名优先生效精确匹配，其次按最长前缀匹配，最后回退到 default；都没有命中时成本记为 0。</li>
                <li>分档按单次调用的输入与输出 Token 总量计价，按首个可容纳用量的档位取价，最后一档不设上限。</li>
                <li>缓存读取价仅在调用方上报缓存 Token 时生效；当前链路暂未采集缓存 Token。</li>
                <li>计价单位不合法时无法保存，以免成本计算失真。</li>
              </ul>
            </Card>
          </div>

          <Card title="按名称测试匹配" sub="输入实际使用的模型名，查看命中的价格规则">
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
