// 数据脱敏（PII）配置卡。
//
// 为什么在「数据源」页而不是单独一个菜单：这条规则真正的作用点在**摄入**（写库前把预览里的
// 手机号/密钥替换掉，见 server/internal/ingest/pipeline.go），属于接入侧配置；
// 以前它和「话题规则」挤在一个页面，话题页撤掉后必须给 PII 一个正确的家。
// 与 Langfuse 的做法一致：配置跟着「接入/设置」走，不单独占一级菜单。
import { useEffect, useState } from 'react';
import { agentApi, apiMissing, type APiiPattern } from '../../data/agentApi';
import { errText } from '../../hooks';
import { Card, Empty, ErrorState, Input, Pill, SkeletonRows, Table, toast } from '../../ui';

interface Draft { id: number; name: string; regex: string }
let seq = 1;
const newId = () => seq++;

/** 正则非法就不要提交：后端拿它去编译，坏一条整份 PII 配置都可能不生效。 */
function regexError(pattern: string): string {
  if (!pattern.trim()) return '不能为空';
  try { new RegExp(pattern); return ''; } catch (e) { return '无法编译：' + (e instanceof Error ? e.message : '正则无效'); }
}

export function PiiRulesCard() {
  const [patterns, setPatterns] = useState<Draft[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [missing, setMissing] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr(''); setMissing(false); setDirty(false);
    agentApi.piiRules()
      .then(r => {
        if (!alive) return;
        setPatterns((r.patterns ?? []).map(p => ({ id: newId(), name: p.name ?? '', regex: p.regex ?? '' })));
        setEnabled(!!r.enabled);
      })
      .catch(e => {
        if (!alive) return;
        if (apiMissing(e)) setMissing(true); else setErr(errText(e));
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [tick]);

  const edit = (id: number, patch: Partial<Draft>) => {
    setPatterns(ps => ps.map(p => (p.id === id ? { ...p, ...patch } : p)));
    setDirty(true);
  };

  const save = async () => {
    const rows = patterns.filter(p => p.name.trim() || p.regex.trim());
    const noName = rows.findIndex(p => !p.name.trim());
    if (noName >= 0) { toast(`第 ${noName + 1} 条规则缺少名称`); return; }
    const dup = rows.findIndex((p, i) => rows.findIndex(q => q.name.trim() === p.name.trim()) !== i);
    if (dup >= 0) { toast(`规则名重名：${rows[dup].name.trim()}（后端要求唯一）`); return; }
    const bad = rows.findIndex(p => regexError(p.regex));
    if (bad >= 0) { toast(`第 ${bad + 1} 条正则有问题：${regexError(rows[bad].regex)}`); return; }
    if (enabled && rows.length === 0) { toast('启用脱敏至少要保留一条规则'); return; }
    setSaving(true);
    try {
      const body: APiiPattern[] = rows.map(p => ({ name: p.name.trim(), regex: p.regex }));
      await agentApi.savePiiRules({ patterns: body, enabled });
      setTick(t => t + 1);
      toast(`已保存 ${body.length} 条 PII 规则（${enabled ? '已启用' : '未启用'}）`);
    } catch (e) {
      toast('保存失败：' + errText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card title="数据脱敏（PII）" sub="命中正则的片段在写入前被替换；关闭后连内置的邮箱/密钥/JWT 也不会脱敏"
      right={<>
        <Pill state={enabled ? 'ok' : 'plain'}>{enabled ? '已启用' : '未启用'}</Pill>
        <button className="btn btn-ghost" data-testid="pii-add"
          onClick={() => { setPatterns(ps => [...ps, { id: newId(), name: '', regex: '' }]); setDirty(true); }}>+ 添加规则</button>
        <button className="btn btn-primary" data-testid="pii-save" onClick={save} disabled={saving || !dirty}>
          {saving ? '保存中…' : '保存规则'}
        </button>
      </>}>
      {err ? <ErrorState msg={err} onRetry={() => setTick(t => t + 1)} />
        : missing ? <Empty main="后端还没有 PII 规则接口" why="当前版本未提供 /api/v1/pii-rules（404/405）"
            action={<button className="btn" onClick={() => setTick(t => t + 1)}>重试</button>} />
          : loading ? <SkeletonRows n={3} />
            : (
              <>
                <label className="row" style={{ gap: 8, fontSize: 13, marginBottom: 8 }}>
                  <input type="checkbox" checked={enabled} data-testid="pii-enabled"
                    onChange={e => { setEnabled(e.target.checked); setDirty(true); }} />
                  <span>启用脱敏</span>
                </label>
                {patterns.length === 0 ? (
                  <Empty main="还没有 PII 规则" why="没有规则时不会做任何脱敏"
                    action={<button className="btn" onClick={() => { setPatterns([{ id: newId(), name: '', regex: '' }]); setDirty(true); }}>添加第一条</button>} />
                ) : (
                  <Table<Draft> dense
                    cols={[
                      { key: 'name', label: '名称', cls: 'col-name', render: r => <Input value={r.name} placeholder="如：手机号" onChange={v => edit(r.id, { name: v })} /> },
                      { key: 'regex', label: '正则', cls: 'col-regex', render: r => <Input value={r.regex} placeholder="\b1[3-9]\d{9}\b" mono onChange={v => edit(r.id, { regex: v })} /> },
                      {
                        key: 'check', label: '校验', render: r => {
                          if (!r.name.trim() && !r.regex.trim()) return <span className="dim">待填写</span>;
                          const e = regexError(r.regex);
                          return e
                            ? <span className="mono" style={{ color: 'var(--bad)', fontSize: 11.5 }}>{e}</span>
                            : <span className="dim" style={{ fontSize: 11.5 }}>可编译</span>;
                        },
                      },
                    ]}
                    rowActions={r => <button onClick={() => { setPatterns(ps => ps.filter(x => x.id !== r.id)); setDirty(true); }}>删除</button>}
                    rows={patterns} />
                )}
                <ul className="notelist">
                  <li>正则非法或名称重名都会拦下整次保存：先修好再存，避免「以为脱了其实没脱」。</li>
                  <li>脱敏发生在摄入阶段，只影响此后的新数据；历史数据不会被改写。</li>
                </ul>
              </>
            )}
    </Card>
  );
}
