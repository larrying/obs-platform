// Prompt 依赖（C2）：正文里 `{{> name@version}}` 引用另一个版本。
//
// 徽标上的数字由正文现算（和后端同一条规则），所以列表里每行不用发一次请求；
// 抽屉打开时才问 GET .../deps，那份数据才是权威的（依赖可能已被删掉）。

import { useEffect, useState } from 'react';
import { Drawer, Pill } from '../../ui';

export type PromptDepRef = { name: string; version: string };

/** 与后端 promptDepRe 同一条规则：名字不含空白/大括号/@，版本到空白或右括号为止 */
const DEP_RE = /\{\{>\s*([^\s{}@>]+)@([^\s{}]+?)\s*\}\}/g;

/** 正文里引用到的版本个数（同一引用只算一次） */
export function countPromptDeps(body?: string): number {
  if (!body) return 0;
  const seen = new Set<string>();
  for (const m of body.matchAll(DEP_RE)) seen.add(`${m[1]}@${m[2]}`);
  return seen.size;
}

function errText(e: unknown): string {
  const s = String((e as Error)?.message ?? e);
  const m = s.match(/"error"\s*:\s*"([^"]*)"/);
  return (m ? m[1] : s.replace(/^\d{3}\s*/, '')).trim();
}

/** 版本行上的「依赖 N」徽标；没有引用就不渲染（空徽标只是噪音） */
export function PromptDepsBadge({ name, version, body, onOpen }: {
  name: string; version: string; body?: string; onOpen: () => void;
}) {
  const n = countPromptDeps(body);
  if (n === 0) return null;
  return (
    <button className="btn btn-ghost" data-testid="pd-badge" data-name={name} data-version={version} data-count={n}
      title="看这版引用了哪些 prompt 版本" style={{ height: 24, fontSize: 11.5 }}
      onClick={onOpen}>依赖 {n}</button>
  );
}

/** 抽屉：已存在的依赖 + 缺失项（红色，带「去创建」） */
export function PromptDepsDrawer({ name, version, onClose, onCreate }: {
  name: string; version: string;
  onClose: () => void;
  onCreate: (name: string, version: string) => void;
}) {
  const [deps, setDeps] = useState<PromptDepRef[]>([]);
  const [missing, setMissing] = useState<PromptDepRef[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr(''); setDeps([]); setMissing([]);
    const url = `/api/v1/prompts/${encodeURIComponent(name)}/${encodeURIComponent(version)}/deps`;
    fetch(url)
      .then(async res => {
        const text = await res.text();
        if (!res.ok) throw new Error(text.trim() || `HTTP ${res.status}`);
        return JSON.parse(text) as { deps?: PromptDepRef[]; missing?: PromptDepRef[] };
      })
      .then(j => {
        if (!alive) return;
        setDeps(Array.isArray(j.deps) ? j.deps : []);
        setMissing(Array.isArray(j.missing) ? j.missing : []);
      })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [name, version]);

  const total = deps.length + missing.length;
  return (
    <Drawer width={640} title={`依赖 · ${name} ${version}`} onClose={onClose}>
      <div className="pad" style={{ paddingTop: 12 }}>
        <div className="dim" style={{ fontSize: 12, marginBottom: 8 }}>
          正文里用 <span className="mono">{'{{> 名称@版本 }}'}</span> 引用另一个版本：保存时校验存在性、自引用和成环，
          这里列出这版引用了谁。
        </div>
        {loading ? <div className="dim" style={{ fontSize: 12 }}>读取中…</div>
          : err ? <div style={{ fontSize: 12, color: 'var(--bad)' }}>{err}</div>
            : total === 0 ? <div className="dim" style={{ fontSize: 12 }}>这一版没有引用别的 prompt 版本</div>
              : (
                <div data-testid="pd-list" style={{ display: 'grid', gap: 4 }}>
                  {deps.map(d => (
                    <div key={`d:${d.name}@${d.version}`} className="row" data-testid="pd-dep"
                      data-name={d.name} data-version={d.version}
                      style={{ gap: 8, border: '1px solid var(--line)', borderRadius: 4, padding: '4px 8px' }}>
                      <span className="mono" style={{ fontSize: 12 }}>{d.name}@{d.version}</span>
                      <span className="spacer" />
                      <Pill state="ok">已存在</Pill>
                    </div>
                  ))}
                  {missing.map(d => (
                    <div key={`m:${d.name}@${d.version}`} className="row" data-testid="pd-missing"
                      data-name={d.name} data-version={d.version}
                      style={{ gap: 8, border: '1px solid var(--bad)', borderRadius: 4, padding: '4px 8px', color: 'var(--bad)' }}>
                      <span className="mono" style={{ fontSize: 12 }}>{d.name}@{d.version}</span>
                      <span style={{ fontSize: 11 }}>还没创建</span>
                      <span className="spacer" />
                      {/* 去创建：跳到 Prompt 管理并把新建版本弹窗预填成这一个缺失的版本 */}
                      <button className="btn" data-testid="pd-create" style={{ height: 22, fontSize: 11.5 }}
                        onClick={() => onCreate(d.name, d.version)}>去创建</button>
                    </div>
                  ))}
                </div>
              )}
      </div>
    </Drawer>
  );
}
