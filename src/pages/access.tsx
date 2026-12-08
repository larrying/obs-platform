// 访问与审计：密钥（谁能写）+ 审计（谁改了什么）。两件事放在一起才有意义。
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useHashTab } from '../hooks';
import { agentApi, type AApiKey, type AAudit } from '../data/agentApi';
import { errText } from '../hooks';
import { Card, Empty, ErrorState, Kpi, NextSteps, PageWrap, Pill, SkeletonRows, Table, TabRow, TitleRow, nf, toast, ts } from '../ui';

export default function Access() {
  const nav = useNavigate();
  const [tab, setTab] = useHashTab('audit');
  const [audit, setAudit] = useState<AAudit[]>([]);
  const [keys, setKeys] = useState<{ mode: string; note: string } | null>(null);
  const [role, setRole] = useState('');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const [tick, setTick] = useState(0);
  // API Key：列表来自 /api-keys（只有前缀 + sha256 前 16 位）；明文只在新建响应里出现一次，
  // 存在 secret 里，关掉横幅就再也拿不回来——这正是“只显示一次”的实现方式。
  const [apiKeys, setApiKeys] = useState<AApiKey[]>([]);
  const [keysLoading, setKeysLoading] = useState(false);
  const [keysErr, setKeysErr] = useState('');
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<{ id: string; value: string } | null>(null);
  const [deleting, setDeleting] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr('');
    Promise.all([agentApi.audit('168h'), agentApi.keys(), agentApi.meta()])
      .then(([a, k, m]) => {
        if (!alive) return;
        setAudit(a.audit ?? []);
        setKeys(k);
        setRole(String((m as { role?: string }).role ?? ''));
      })
      .catch(e => alive && setErr(errText(e)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [tick]);

  const view = audit.filter(a => !q || [a.user, a.action, a.target, a.ip].some(v => String(v ?? '').toLowerCase().includes(q.toLowerCase())));

  const reloadKeys = useCallback(() => {
    setKeysLoading(true); setKeysErr('');
    agentApi.apiKeys()
      .then(r => setApiKeys(r.keys ?? []))
      .catch(e => setKeysErr(errText(e)))
      .finally(() => setKeysLoading(false));
  }, []);

  // 列表只在密钥 tab 上拉：审计是默认 tab，不该为一个看不见的卡片多打一次请求
  useEffect(() => { if (tab === 'keys') reloadKeys(); }, [tab, reloadKeys]);

  const createKey = async () => {
    const name = newName.trim();
    if (!name || creating) return;
    setCreating(true);
    try {
      const r = await agentApi.createApiKey(name);
      setApiKeys(list => [r.key, ...list]);
      setSecret({ id: r.key.id, value: r.secret });
      setNewName('');
      setKeysErr('');
      toast('已生成密钥：明文只显示这一次');
    } catch (e) {
      toast('生成失败：' + errText(e));
    }
    setCreating(false);
  };

  const deleteKey = async (k: AApiKey) => {
    if (deleting) return;
    if (!window.confirm(`删除密钥「${k.name}」？用它的客户端会立刻失去凭证。`)) return;
    setDeleting(k.id);
    try {
      await agentApi.deleteApiKey(k.id);
      setApiKeys(list => list.filter(x => x.id !== k.id));
      if (secret?.id === k.id) setSecret(null);
      toast('已删除密钥');
    } catch (e) {
      toast('删除失败：' + errText(e));
    }
    setDeleting('');
  };

  const copySecret = async () => {
    if (!secret) return;
    try {
      await navigator.clipboard.writeText(secret.value);
      toast('已复制到剪贴板');
    } catch {
      toast('浏览器拒绝了剪贴板写入：请手动选中复制');
    }
  };

  return (
    <PageWrap>
      <TitleRow title="访问与审计"
        actions={<span className="dim" style={{ fontSize: 12 }}>
          当前角色 <Pill state="plain">{role || '未启用鉴权'}</Pill>
        </span>} />
      <div className="queryrow">
        <TabRow tabs={[['audit', '审计', audit.length], ['keys', '密钥']]} value={tab} onChange={setTab} />
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {err && <Card title="加载失败"><ErrorState msg={err} onRetry={() => setTick(t => t + 1)} /></Card>}

        {tab === 'audit' && (
          <Card title="审计日志" sub="近 7 天 · 所有非 GET 的 /api/v1 写操作都会留痕"
            right={<input className="input" style={{ maxWidth: 240 }} placeholder="搜操作者 / 动作 / 对象 / IP"
              value={q} onChange={e => setQ(e.target.value)} />}>
            {loading ? <SkeletonRows n={6} /> : view.length === 0 ? (
              <Empty main={q ? '没有匹配的审计记录' : '还没有审计记录'}
                why={q ? '换个关键词试试' : '目前鉴权模式为 none，所有人按 local/admin 记录；启用鉴权后会记录真实用户、角色与 IP'}
                action={<button className="btn" onClick={() => { setQ(''); setTick(t => t + 1); }}>刷新</button>} />
            ) : (
              <Table<AAudit> dense cols={[
                { key: 'ts_ms', label: '时间', render: r => <span className="mono">{ts(r.ts_ms ?? 0)}</span> },
                { key: 'user', label: '操作者', render: r => <span className="mono">{r.user || '—'}</span> },
                { key: 'role', label: '角色', render: r => <Pill state="plain">{r.role || '—'}</Pill> },
                { key: 'action', label: '动作', render: r => <Pill state="plain">{r.action || '—'}</Pill> },
                { key: 'target', label: '对象', render: r => <span className="mono dim">{r.target || '—'}</span> },
                { key: 'ip', label: 'IP', render: r => <span className="mono dim">{r.ip || '—'}</span> },
                { key: 'detail', label: '详情', render: r => <span className="dim clamp1" style={{ maxWidth: 320 }} title={r.detail}>{r.detail || '—'}</span> },
              ]} rows={view} />
            )}
          </Card>
        )}

        {tab === 'keys' && (
          <div data-testid="keys-page">
            <Card title="API Key" sub="写入与查询凭证 · 明文只在生成时显示一次，列表只留前 8 位前缀与 sha256 前 16 位"
              right={<span className="dim" style={{ fontSize: 11.5 }}>{apiKeys.length} 个密钥</span>}>
              <div className="row" style={{ gap: 8, marginBottom: 10 }}>
                <input className="input" style={{ maxWidth: 280 }} value={newName} maxLength={64}
                  placeholder="密钥名称（例如 ci-writer / grafana）"
                  onChange={e => setNewName(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') void createKey(); }} />
                <button className="btn btn-primary" data-testid="keys-new" disabled={!newName.trim() || creating} onClick={() => void createKey()}>
                  {creating ? '生成中…' : '+ 生成密钥'}
                </button>
                <span className="spacer" />
                <button className="btn btn-ghost" onClick={reloadKeys} disabled={keysLoading}>刷新</button>
              </div>

              {/* 只显示一次：明文只入过一次 state，离开本页或点“我已保存”就没了，后端也拿不回来 */}
              {secret && (
                <div style={{ border: '1px solid #c98a00', background: 'rgba(245,166,35,.08)', borderRadius: 6, padding: 10, marginBottom: 10 }}>
                  <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <strong>只显示这一次</strong>
                    <span className="dim" style={{ fontSize: 12 }}>离开本页后无法再查看。请立刻复制并保存到安全的地方；丢了只能删除重建。</span>
                  </div>
                  <div className="row" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                    <code className="mono" data-testid="keys-secret" style={{ flex: 1, minWidth: 260, wordBreak: 'break-all', fontSize: 12.5 }}>{secret.value}</code>
                    <button className="btn btn-primary" data-testid="keys-copy" onClick={() => void copySecret()}>复制</button>
                    <button className="btn btn-ghost" onClick={() => setSecret(null)}>我已保存</button>
                  </div>
                </div>
              )}

              {keysErr ? <ErrorState msg={keysErr} onRetry={reloadKeys} />
                : keysLoading && apiKeys.length === 0 ? <SkeletonRows n={3} />
                  : apiKeys.length === 0 ? (
                    <div data-testid="keys-empty">
                      <Empty main="还没有 API Key" why="填个名字生成一把给 CI / Grafana / 客户端用；明文只在生成时显示一次"
                        action={<button className="btn" disabled={!newName.trim() || creating} onClick={() => void createKey()}>生成第一把密钥</button>} />
                    </div>
                  ) : (
                    <table className="tbl dense">
                      <thead><tr>
                        <th>名称</th><th>前缀</th><th>创建时间</th><th>最后使用</th><th>状态</th><th style={{ width: 64 }} />
                      </tr></thead>
                      <tbody>
                        {apiKeys.map(k => (
                          <tr key={k.id} data-testid={`keys-row-${k.id}`}>
                            <td>{k.name}</td>
                            <td className="mono">
                              {k.prefix}… <span className="dim" title="sha256(密钥) 的前 16 位，用来核对手上这把是不是列表里那把">· sha256 {k.hash_prefix}</span>
                            </td>
                            <td className="mono">{ts(k.created_ms)}</td>
                            <td className="dim">{k.last_used_ms ? ts(k.last_used_ms) : '未使用'}</td>
                            <td><Pill state={k.status === 'active' ? 'ok' : 'plain'}>{k.status === 'active' ? '有效' : k.status}</Pill></td>
                            <td>
                              <button className="btn btn-ghost" data-testid="keys-delete" style={{ height: 22 }}
                                disabled={deleting === k.id} onClick={() => void deleteKey(k)}>删除</button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
            </Card>
            <div style={{ height: 10 }} />
            <div className="grid2">
              <Card title="鉴权状态" sub="请求鉴权口径（与上面的密钥列表分开）">
                <div className="kpis" style={{ marginBottom: 10 }}>
                  <Kpi label="鉴权模式" value={keys?.mode ?? 'none'}
                    tone={keys?.mode && keys.mode !== 'none' ? 'neutral' : 'warn'}
                    foot={keys?.mode === 'none' ? '未启用：所有请求按本地 admin 处理' : '已启用'} />
                  <Kpi label="可写角色" value={keys?.mode === 'none' ? '全部' : 'admin'} foot="dev 角色只读" />
                </div>
                <div className="dim" style={{ fontSize: 12, lineHeight: 1.7 }}>
                  {keys?.note || '鉴权未启用。'} <br />
                  这里生成的密钥以 sha256 存在控制面（明文不落库，列表不可回显）；请求是否要求凭证仍由
                  auth.mode（none / apikey / ldap）与 bootstrap token 决定。
                </div>
              </Card>
              <Card title="谁会写审计" sub="写操作留痕范围">
                <ul className="dim" style={{ fontSize: 12, lineHeight: 1.9, paddingLeft: 18, margin: 0 }}>
                  <li>新建 Prompt / 数据集 / 实验</li>
                  <li>修改评估器阈值与启停</li>
                  <li>运行评估、校验聚合</li>
                  <li>导出报表、跑接入自检</li>
                  <li>密钥增删与轮换</li>
                </ul>
              </Card>
            </div>
          </div>
        )}

        <NextSteps items={[
          ['看数据源接入', () => nav('/datasources')],
          ['看存储与保留', () => nav('/platform/storage')],
        ]} />
      </div>
    </PageWrap>
  );
}

void nf;
