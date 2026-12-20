// 评估模板（P0-1，对齐 Langfuse Evals › Templates）：
// 可编辑 LLM-as-judge 模板 = prompt + 允许的 trace 变量 + 输出类型（数值/布尔/分类）。
// 新建同名模板 = 新版本（后端自增版本号、id 不变）；「试跑」用样本链路渲染并（若配置 judge）真跑一次。
import { useEffect, useMemo, useState } from 'react';
import { Card, Drawer, Empty, Field, Input, Modal, Pill, Select, SkeletonRows, Table, toast } from '../../ui';
import { evalTemplateApi, type EvalTemplate, type EvalTemplateTestResult } from '../../data/aiExtrasApi';

const ALLOWED_VARS = ['input', 'output', 'tools', 'model', 'error', 'trace_name', 'service', 'app'];
const VAR_RE = /\{\{([A-Za-z0-9_]+)\}\}/g;

const judgeNotice = (msg?: string) => {
  if (!msg) return '尚未配置评审模型，当前仅展示渲染后的评审提示词。';
  if (/OBS_AI_|eval\.judge|未配置评估模型|未配置 judge/i.test(msg)) {
    return '尚未配置评审模型，当前仅展示渲染后的评审提示词。请先在「AI 模型设置」中配置模型，再回来试跑。';
  }
  return msg;
};

type Draft = {
  id: string; name: string; prompt: string; description: string;
  output_kind: 'numeric' | 'boolean' | 'categorical';
  categories: string; // label=value, ... for categorical
  enabled: boolean; model: string;
};

const blank = (): Draft => ({
  id: '', name: '', prompt: '', description: '', output_kind: 'numeric', categories: '', enabled: true, model: '',
});

function toDraft(t: EvalTemplate): Draft {
  return {
    id: t.id, name: t.name, prompt: t.prompt, description: t.description ?? '',
    output_kind: t.output_kind || 'numeric',
    categories: (t.categories ?? []).map(c => `${c.label}=${c.value}`).join(', '),
    enabled: t.enabled !== false, model: t.model ?? '',
  };
}

function fromDraft(d: Draft): EvalTemplate {
  const cats = d.categories.split(',').map(s => s.trim()).filter(Boolean).map(s => {
    const [label, raw] = s.split('=').map(x => x.trim());
    return { label, value: raw ? Number(raw) : 0 };
  });
  return {
    id: d.id, name: d.name.trim(), version: 0, prompt: d.prompt,
    vars: [], output_kind: d.output_kind,
    ...(d.output_kind === 'categorical' ? { categories: cats } : {}),
    ...(d.description.trim() ? { description: d.description.trim() } : {}),
    ...(d.model.trim() ? { model: d.model.trim() } : {}),
    enabled: d.enabled,
  };
}

function draftProblem(d: Draft): string {
  if (!d.name.trim()) return '名称不能为空';
  if (!d.prompt.trim()) return '提示词不能为空';
  if (d.output_kind === 'categorical') {
    const parts = d.categories.split(',').map(s => s.trim()).filter(Boolean);
    if (!parts.length) return '分类输出至少需要一个「标签=分值」';
    for (const p of parts) {
      const [label, raw] = p.split('=').map(x => x.trim());
      if (!label) return '分类标签不能为空';
      if (raw !== undefined && raw !== '' && !Number.isFinite(Number(raw))) return `分类分值非法：${p}`;
    }
  }
  return '';
}

export function EvalTemplatesPanel() {
  const [list, setList] = useState<EvalTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [formErr, setFormErr] = useState('');
  const [testRes, setTestRes] = useState<EvalTemplateTestResult | null>(null);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr('');
    evalTemplateApi.list()
      .then(r => { if (alive) setList(r.templates ?? []); })
      .catch(e => { if (alive) setErr(String((e as Error).message ?? e).replace(/^\d{3}\s*/, '')); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [tick]);

  const extracted = useMemo(() => {
    const out: string[] = [];
    for (const m of (draft?.prompt ?? '').matchAll(VAR_RE)) if (!out.includes(m[1])) out.push(m[1]);
    return out;
  }, [draft?.prompt]);
  const unknownVars = extracted.filter(v => !ALLOWED_VARS.includes(v));

  const save = async () => {
    if (!draft) return;
    const problem = draftProblem(draft) || (unknownVars.length ? `不支持的模板变量：${unknownVars.join(', ')}` : '');
    if (problem) { setFormErr(problem); return; }
    setSaving(true); setFormErr('');
    try {
      const saved = await evalTemplateApi.save({ ...fromDraft(draft), version: 0, ...(draft.id ? {} : {}) });
      // 同名已存在 → 后端按新版本保存；提示里带回真实版本号。
      toast(`${draft.id ? '已保存' : '已创建'} ${saved.template.name} v${saved.template.version}`);
      setList(saved.templates ?? []);
      setDraft(null);
      setTick(t => t + 1);
    } catch (e) {
      setFormErr(String((e as Error).message ?? e).replace(/^\d{3}\s*/, ''));
    } finally { setSaving(false); }
  };

  const runTest = async (tpl: EvalTemplate) => {
    setTesting(true); setTestRes(null);
    try {
      const r = await evalTemplateApi.test(tpl);
      setTestRes(r);
    } catch (e) {
      toast('试跑失败：' + String((e as Error).message ?? e).replace(/^\d{3}\s*/, ''));
    } finally { setTesting(false); }
  };

  const remove = async (t: EvalTemplate) => {
    if (!window.confirm(`删除评估模板「${t.name}」（v${t.version}）？绑定了它的评估器会回退到内置 judge。`)) return;
    try {
      const r = await evalTemplateApi.remove(t.id);
      setList(r.templates ?? []); toast(`已删除模板 ${t.name}`); setTick(x => x + 1);
    } catch (e) { toast('删除失败：' + String((e as Error).message ?? e).replace(/^\d{3}\s*/, '')); }
  };

  return (
    <Card title="评估模板" sub="可编辑的大模型评审提示词（同名保存自动升版本）"
      right={<button className="btn btn-primary" style={{ height: 26 }} data-testid="eval-tpl-new"
        onClick={() => { setDraft(blank()); setFormErr(''); }}>+ 新建模板</button>}>
      {err ? <div className="field-error">{err} <button className="lnk" onClick={() => setTick(t => t + 1)}>重试</button></div>
        : loading ? <SkeletonRows n={3} />
          : list.length === 0 ? <Empty main="还没有评估模板" why="新建模板后，可在评估器的评估设置中绑定为评审提示词" />
            : (
              <Table<EvalTemplate> dense
                cols={[
                  { key: 'name', label: '名称', render: r => <b className="mono">{r.name}</b> },
                  { key: 'version', label: '版本', render: r => <Pill state="plain">v{r.version}</Pill> },
                  { key: 'output_kind', label: '输出', render: r => r.output_kind === 'categorical' ? '分类' : r.output_kind === 'boolean' ? '布尔' : '数值' },
                  { key: 'vars', label: '变量', render: r => <span className="dim mono" style={{ fontSize: 11 }}>{(r.vars ?? []).length ? r.vars.join(', ') : '—'}</span> },
                  { key: 'enabled', label: '状态', render: r => (r.enabled !== false ? <Pill state="ok">启用</Pill> : <Pill state="plain">停用</Pill>) },
                  { key: 'desc', label: '说明', render: r => <span className="dim">{r.description || '—'}</span> },
                ]}
                rows={list}
                rowActions={r => (
                  <span className="row" style={{ gap: 4 }}>
                    <button className="btn btn-ghost" style={{ height: 24 }} data-testid={`eval-tpl-edit-${r.name}`}
                      onClick={() => { setDraft(toDraft(r)); setFormErr(''); }}>编辑</button>
                    <button className="btn btn-ghost" style={{ height: 24 }} data-testid={`eval-tpl-test-${r.name}`}
                      disabled={testing} onClick={() => { setDraft(null); void runTest(r); }}>试跑</button>
                    <button className="btn btn-ghost" style={{ height: 24 }} data-testid={`eval-tpl-del-${r.name}`}
                      onClick={() => void remove(r)}>删除</button>
                  </span>
                )} />
            )}
      {testRes && (
        <Drawer title={`模板试跑 · ${testRes.template.name} v${testRes.template.version}`} onClose={() => setTestRes(null)} width={680}>
          <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="dim" style={{ fontSize: 12 }}>样本链路：<span className="mono">{testRes.trace_id}</span></div>
            {typeof testRes.score === 'number' ? (
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <Pill state={testRes.score >= 0.7 ? 'ok' : 'bad'}>{testRes.label || '结论'} · {testRes.score.toFixed(2)}</Pill>
                <span style={{ fontSize: 12 }}>{testRes.reasoning}</span>
              </div>
            ) : (
              <div style={{ fontSize: 12, padding: '8px 10px', border: '1px solid var(--line)', borderRadius: 4, background: 'var(--bg2)', color: 'var(--t2)' }}>
                {judgeNotice(testRes.judge_error)}
              </div>
            )}
            <div>
              <div className="dim" style={{ fontSize: 11.5, marginBottom: 4 }}>系统提示词（渲染后的模板）</div>
              <pre className="mono" style={{ whiteSpace: 'pre-wrap', fontSize: 11.5, margin: 0, padding: 8, border: '1px solid var(--line)', borderRadius: 4, maxHeight: 230, overflow: 'auto' }}>{testRes.system}</pre>
            </div>
            <div>
              <div className="dim" style={{ fontSize: 11.5, marginBottom: 4 }}>用户消息（按声明变量组装）</div>
              <pre className="mono" style={{ whiteSpace: 'pre-wrap', fontSize: 11.5, margin: 0, padding: 8, border: '1px solid var(--line)', borderRadius: 4, maxHeight: 230, overflow: 'auto' }}>{testRes.user}</pre>
            </div>
          </div>
        </Drawer>
      )}
      {draft && (
        <Modal title={draft.id ? `编辑模板 · ${draft.name}` : '新建评估模板'} onClose={() => setDraft(null)} wide
          footer={<>
            <button className="btn" onClick={() => setDraft(null)}>取消</button>
            <button className="btn btn-primary" data-testid="eval-tpl-save" disabled={saving} onClick={() => void save()}>{saving ? '保存中…' : '保存'}</button>
          </>}>
          <div className="grid2">
            <Field label="名称" hint="同名再保存 = 新版本">
              <Input value={draft.name} onChange={v => setDraft({ ...draft, name: v })} placeholder="如 refund_accuracy" />
            </Field>
            <Field label="输出类型" hint="决定评审模型返回的结果格式">
              <Select value={draft.output_kind} onChange={v => setDraft({ ...draft, output_kind: v as Draft['output_kind'] })}
                options={[['numeric', '数值 0–1'], ['boolean', '通过 / 不通过'], ['categorical', '分类标签']]} />
            </Field>
          </div>
          <Field label="说明" hint="可留空"><Input value={draft.description} onChange={v => setDraft({ ...draft, description: v })} placeholder="这个评估器关注什么" /></Field>
          {draft.output_kind === 'categorical' && (
            <Field label="分类档位" hint="格式：标签=分值，逗号分隔；如 good=1, weak=0">
              <Input value={draft.categories} onChange={v => setDraft({ ...draft, categories: v })} placeholder="good=1, weak=0" mono />
            </Field>
          )}
          <Field label="系统提示词" hint="可用 {{变量}}：input / output / tools / model / error / trace_name / service / app">
            <textarea className="input mono" data-testid="eval-tpl-prompt" rows={7} value={draft.prompt}
              style={{ lineHeight: 1.55 }} placeholder="你是评审员，只输出 JSON：score / label / reason…"
              onChange={e => setDraft({ ...draft, prompt: e.target.value })} />
          </Field>
          <div className="dim" style={{ fontSize: 11.5, marginTop: -4 }}>
            从提示词识别到变量：{extracted.length ? <span className="mono">{extracted.join(', ')}</span> : '无'}
            {unknownVars.length > 0 && <span style={{ color: 'var(--bad)' }}> · 不支持：{unknownVars.join(', ')}</span>}
          </div>
          <Field label="评审模型（可选）" hint="留空沿用平台默认评估模型">
            <Input value={draft.model} onChange={v => setDraft({ ...draft, model: v })} placeholder="如 deepseek-chat" mono />
          </Field>
          <label className="row" style={{ gap: 8, fontSize: 13 }}>
            <input type="checkbox" checked={draft.enabled} onChange={e => setDraft({ ...draft, enabled: e.target.checked })} />
            <span>启用（新版本保存后生效）</span>
          </label>
          {formErr && <div className="field-error" data-testid="eval-tpl-error">{formErr}</div>}
        </Modal>
      )}
    </Card>
  );
}
