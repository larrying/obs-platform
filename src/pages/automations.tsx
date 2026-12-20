// 自动化（P2，对齐 Langfuse Automations）：告警创建后按条件把事件 POST 到外部 webhook。
// 后端 GET/POST /automations（全量文档替换）+ POST /automations/{id}/test 已有；
// 这里补管理界面：新建/编辑/启停/测试/删除。
import { useEffect, useState } from 'react';
import { automationsApi, type Automation } from '../data/aiExtrasApi';
import { errText } from '../hooks';
import { Card, Empty, ErrorState, Field, Input, Modal, PageWrap, Pill, SEVERITY_TEXT, SkeletonRows, Table, TitleRow, toast } from '../ui';

const SEVERITIES: [string, string][] = [['critical', '严重'], ['warning', '警告'], ['info', '提示']];
type Draft = { id: string; name: string; enabled: boolean; severity: string[]; url: string; secret: string; headers: string };
const blank = (): Draft => ({ id: '', name: '', enabled: true, severity: ['critical'], url: '', secret: '', headers: '' });

function toDraft(a: Automation): Draft {
  return {
    id: a.id, name: a.name, enabled: a.enabled, severity: a.trigger?.severity ?? [],
    url: a.action?.url ?? '', secret: a.action?.secret ?? '',
    headers: Object.entries(a.action?.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n'),
  };
}

function parseHeaders(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export default function Automations() {
  const [list, setList] = useState<Automation[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [formErr, setFormErr] = useState('');
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState('');
  const [testOut, setTestOut] = useState<Record<string, string>>({});

  useEffect(() => {
    let alive = true; setLoading(true); setErr('');
    automationsApi.list()
      .then(r => { if (alive) setList(r.automations ?? []); })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [tick]);

  const persist = async (next: Automation[], ok: string) => {
    const r = await automationsApi.save(next);
    setList(r.automations ?? []); toast(ok);
  };

  const saveDraft = async () => {
    if (!draft) return;
    if (!draft.name.trim()) { setFormErr('名称不能为空'); return; }
    if (!/^https?:\/\//i.test(draft.url.trim())) { setFormErr('Webhook 地址必须是 http(s) URL'); return; }
    if (!draft.severity.length) { setFormErr('至少选择一个触发级别（不选 = 所有级别，请明确勾选或改成全部）'); return; }
    setSaving(true); setFormErr('');
    const item: Automation = {
      id: draft.id, name: draft.name.trim(), enabled: draft.enabled,
      trigger: { type: 'alert', severity: draft.severity },
      action: { type: 'webhook', url: draft.url.trim(), secret: draft.secret, headers: parseHeaders(draft.headers) },
    };
    const next = draft.id ? list.map(a => (a.id === draft.id ? item : a)) : [...list, item];
    try {
      await persist(next, draft.id ? `已保存告警自动化 ${item.name}` : `已创建告警自动化 ${item.name}`);
      setDraft(null);
    } catch (e) { setFormErr(errText(e)); } finally { setSaving(false); }
  };

  const toggle = async (a: Automation) => {
    try {
      await persist(list.map(x => (x.id === a.id ? { ...x, enabled: !x.enabled } : x)), `${!a.enabled ? '已启用' : '已停用'}告警自动化 ${a.name}`);
    } catch (e) { toast('切换失败：' + errText(e)); }
  };

  const remove = async (a: Automation) => {
    if (!window.confirm(`删除告警自动化「${a.name}」？`)) return;
    try { await persist(list.filter(x => x.id !== a.id), `已删除 ${a.name}`); }
    catch (e) { toast('删除失败：' + errText(e)); }
  };

  const runTest = async (a: Automation) => {
    setTestingId(a.id);
    try {
      const r = await automationsApi.test(a.id);
      const msg = r.ok ? `测试已送达（HTTP ${r.status_code ?? '—'} · ${r.duration_ms ?? 0}ms）` : `测试失败：${r.error || ('HTTP ' + (r.status_code ?? '—'))}`;
      setTestOut(o => ({ ...o, [a.id]: msg }));
      toast(r.ok ? `测试事件已送达告警自动化 ${a.name}` : `测试失败：${r.error || r.status_code}`);
    } catch (e) { toast('测试失败：' + errText(e)); }
    finally { setTestingId(''); }
  };

  return (
    <PageWrap>
      <TitleRow title="告警自动化" actions={<span className="dim" style={{ fontSize: 12 }}>{list.length} 条规则</span>} />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <Card title="告警自动化规则" sub="按触发级别匹配并发送到 Webhook · 同一规则每分钟最多 10 次，30 秒内重复事件合并"
          right={<button className="btn btn-primary" data-testid="auto-new" onClick={() => { setDraft(blank()); setFormErr(''); }}>+ 新建告警自动化</button>}>
          {err ? <ErrorState msg={err} onRetry={() => setTick(t => t + 1)} />
            : loading ? <SkeletonRows n={4} />
              : list.length === 0 ? <Empty main="还没有告警自动化" why="创建一条规则：指定级别的告警触发时，将事件发送到外部系统"
                action={<button className="btn btn-primary" onClick={() => { setDraft(blank()); setFormErr(''); }}>+ 新建告警自动化</button>} />
                : (
                  <Table<Automation> dense
                    widths={{ name: '14%', enabled: '6%', severity: '8%', url: '18%', secret: '8%', test: '22%' }}
                    cols={[
                      { key: 'name', label: '名称', render: a => <b title={a.name}>{a.name}</b> },
                      { key: 'enabled', label: '状态', render: a => (a.enabled ? <Pill state="ok">启用</Pill> : <Pill state="plain">停用</Pill>) },
                      { key: 'severity', label: '触发级别', render: a => (a.trigger?.severity?.length
                        ? a.trigger.severity.map(s => SEVERITY_TEXT[s]?.label ?? s).join(' / ')
                        : '全部') },
                      { key: 'url', label: 'Webhook', render: a => <span className="mono" title={a.action?.url}>{a.action?.url}</span> },
                      { key: 'secret', label: '签名密钥', render: a => (a.action?.secret ? <span className="dim">已配置</span> : <span className="dim">—</span>) },
                      { key: 'test', label: '测试结果', render: a => (testOut[a.id] ? <span style={{ fontSize: 11.5 }} title={testOut[a.id]}>{testOut[a.id]}</span> : <span className="dim">—</span>) },
                    ]}
                    rows={list}
                    rowActions={a => (
                      <span className="row" style={{ gap: 4 }}>
                        <button className="btn btn-ghost" style={{ height: 24 }} disabled={testingId === a.id} data-testid={`auto-test-${a.id}`} onClick={() => void runTest(a)}>{testingId === a.id ? '测试中…' : '测试'}</button>
                        <button className="btn btn-ghost" style={{ height: 24 }} data-testid={`auto-toggle-${a.id}`} onClick={() => void toggle(a)}>{a.enabled ? '停用' : '启用'}</button>
                        <button className="btn btn-ghost" style={{ height: 24 }} data-testid={`auto-edit-${a.id}`} onClick={() => { setDraft(toDraft(a)); setFormErr(''); }}>编辑</button>
                        <button className="btn btn-ghost" style={{ height: 24 }} data-testid={`auto-del-${a.id}`} onClick={() => void remove(a)}>删除</button>
                      </span>
                    )} />
                )}
        </Card>
      </div>
      {draft && (
        <Modal title={draft.id ? `编辑告警自动化 · ${draft.name}` : '新建告警自动化'} onClose={() => setDraft(null)} wide
          footer={<>
            <button className="btn" onClick={() => setDraft(null)}>取消</button>
            <button className="btn btn-primary" data-testid="auto-save" disabled={saving} onClick={() => void saveDraft()}>{saving ? '保存中…' : '保存'}</button>
          </>}>
          <div className="grid2">
            <Field label="名称"><Input value={draft.name} onChange={v => setDraft({ ...draft, name: v })} placeholder="如 严重告警 → 值班群" /></Field>
            <Field label="状态">
              <label className="row" style={{ gap: 8, fontSize: 13, height: 32 }}>
                <input type="checkbox" checked={draft.enabled} onChange={e => setDraft({ ...draft, enabled: e.target.checked })} />
                <span>启用</span>
              </label>
            </Field>
          </div>
          <Field label="触发级别" hint="命中任意一个级别即触发">
            <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
              {SEVERITIES.map(([v, l]) => (
                <label key={v} className="row" style={{ gap: 5, fontSize: 12.5 }}>
                  <input type="checkbox" checked={draft.severity.includes(v)}
                    onChange={e => setDraft({ ...draft, severity: e.target.checked ? [...new Set([...draft.severity, v])] : draft.severity.filter(x => x !== v) })} />
                  <span>{l}</span>
                </label>
              ))}
            </div>
          </Field>
          <Field label="Webhook 地址" hint="支持 http(s) 地址；告警事件会以 JSON 格式发送">
            <Input value={draft.url} onChange={v => setDraft({ ...draft, url: v })} placeholder="https://hooks.example.internal/obs" mono />
          </Field>
          <div className="grid2">
            <Field label="签名密钥" hint="可选；配置后请求带 X-Obs-Signature HMAC-SHA256">
              <Input value={draft.secret} onChange={v => setDraft({ ...draft, secret: v })} placeholder="可留空" mono />
            </Field>
            <Field label="自定义请求头" hint="每行填写 key: value（可留空）">
              <textarea className="input mono" rows={2} style={{ width: '100%', fontSize: 12 }} value={draft.headers}
                aria-label="自定义请求头" placeholder={'Authorization: Bearer …'}
                onChange={e => setDraft({ ...draft, headers: e.target.value })} />
            </Field>
          </div>
          {formErr && <div className="field-error" data-testid="auto-error">{formErr}</div>}
        </Modal>
      )}
    </PageWrap>
  );
}
