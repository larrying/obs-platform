import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { apmApi, type ApmFunnel } from '../data/apmApi';
import { errText, useGlobalWin, useUrlState } from '../hooks';
import { Empty, ErrorState, SkeletonRows, TitleRow, toast } from '../ui';

export default function ApmFunnelsPage() {
  const nav = useNavigate();
  const [win] = useGlobalWin('6h');
  const [items, setItems] = useState<ApmFunnel[]>([]);
  const [total, setTotal] = useState(0);
  const [u, setU] = useUrlState({ q: '', sort: 'updated_at', dir: 'desc', page: '1' });
  const q = u.q;
  const setQ = (v: string) => setU({ q: v, page: '1' });
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [formErr, setFormErr] = useState('');

  const load = useCallback(() => {
    let alive = true;
    setLoading(true);
    setErr('');
    apmApi.listFunnels({ q: q.trim() || undefined, sort: u.sort, dir: u.dir, page: Number(u.page) || 1, size: 20 })
      .then(r => { if (!alive) return; setItems(r.items ?? []); setTotal(r.total ?? 0); })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [q, u.sort, u.dir, u.page]);
  useEffect(load, [load, tick]);

  const create = async () => {
    const n = name.trim();
    if (!n) { setFormErr('请输入漏斗名称'); return; }
    setCreating(true);
    setFormErr('');
    try {
      const res = await apmApi.createFunnel({ funnel_name: n });
      setName('');
      toast('已创建漏斗');
      nav(`/apm/traces/funnels/${encodeURIComponent(res.funnel_id)}`);
    } catch (e) {
      setFormErr(errText(e));
    } finally {
      setCreating(false);
    }
  };

  const remove = async (f: ApmFunnel) => {
    if (!window.confirm(`删除漏斗「${f.funnel_name}」？`)) return;
    try {
      await apmApi.deleteFunnel(f.funnel_id);
      toast('已删除漏斗');
      setTick(t => t + 1);
    } catch (e) {
      toast('删除失败：' + errText(e));
    }
  };

  return (
    <div className="page sg-page" data-testid="apm-funnels-page">
      <TitleRow
        title={<span className="sg-title">Funnels</span>}
        actions={<span className="sg-sub">Create and manage tracing funnels. · {win}</span>}
      />
      <div className="queryrow sg-toolbar" data-testid="funnels-toolbar">
        <input className="input" style={{ width: 240 }} value={q} onChange={e => setQ(e.target.value)}
          placeholder="搜索漏斗名称 / 描述" aria-label="搜索漏斗" data-testid="funnels-search" />
        <select className="input" value={u.sort} onChange={e => setU({ sort: e.target.value, page: '1' })} aria-label="排序字段" data-testid="funnels-sort">
          <option value="updated_at">最近更新</option>
          <option value="created_at">创建时间</option>
          <option value="name">名称</option>
        </select>
        <button type="button" className="btn" onClick={() => setU({ dir: u.dir === 'asc' ? 'desc' : 'asc', page: '1' })} data-testid="funnels-sort-dir">
          {u.dir === 'asc' ? '升序 ↑' : '降序 ↓'}
        </button>
        <span className="spacer" />
        <input className="input" style={{ width: 220 }} value={name} onChange={e => setName(e.target.value)}
          placeholder="新漏斗名称" aria-label="新漏斗名称" data-testid="funnel-new-name" />
        <button type="button" className="btn btn-primary" disabled={creating} onClick={() => void create()} data-testid="funnel-new-submit">
          {creating ? '创建中…' : '+ 新建漏斗'}
        </button>
      </div>
      {formErr ? <div className="pad" style={{ color: 'var(--bad)' }} data-testid="funnel-create-error">{formErr}</div> : null}
      <div className="pad fill" style={{ overflow: 'auto' }} data-testid="funnels-list">
        {loading && items.length === 0 ? <SkeletonRows n={5} /> : err ? (
          <ErrorState msg={err} onRetry={() => setTick(t => t + 1)} hint="GET /api/v1/apm/funnels" />
        ) : items.length === 0 ? (
          <Empty main={q.trim() ? '没有匹配的漏斗' : 'No funnels yet.'}
            why={q.trim() ? '换一个关键词或清除搜索。' : 'Create a funnel to start analyzing your data'}
            action={q.trim() ? <button className="btn" onClick={() => setQ('')}>清除搜索</button> : undefined} />
        ) : (
          <>
            <div className="sg-sub" style={{ marginBottom: 8 }}>{total} 个漏斗</div>
            {items.map(f => (
              <div key={f.funnel_id} className="card" data-testid={`funnel-item-${f.funnel_id}`}
                style={{ padding: 12, marginBottom: 8, display: 'flex', gap: 12, alignItems: 'center' }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <button type="button" className="lnk" onClick={() => nav(`/apm/traces/funnels/${encodeURIComponent(f.funnel_id)}`)}
                    data-testid="funnel-item-open" style={{ fontWeight: 600, fontSize: 14 }}>{f.funnel_name}</button>
                  <div className="sg-sub" style={{ marginTop: 2 }}>
                    {f.steps?.length ?? 0} 步 · v{f.version} · {f.description || '无描述'}
                    {f.updated_at ? ` · 更新于 ${new Date(f.updated_at).toLocaleString('zh-CN', { hour12: false })}` : ''}
                  </div>
                </div>
                <button type="button" className="btn btn-ghost" onClick={() => void remove(f)} data-testid="funnel-item-delete">删除</button>
              </div>
            ))}
          </>
        )}
      </div>
    </div>
  );
}
