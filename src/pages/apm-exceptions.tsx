import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { apmApi, type ApmExceptionGroup } from '../data/apmApi';
import { errText, useGlobalWin } from '../hooks';
import { Empty, ErrorState, SkeletonRows, TitleRow } from '../ui';

export default function ApmExceptionsPage() {
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const [win] = useGlobalWin('6h');
  const service = sp.get('service') || '';
  const exceptionType = sp.get('exceptionType') || '';
  const q = sp.get('q') || '';
  const tagsRaw = sp.get('tags') || '';
  const sortKey = sp.get('sort') || 'count';
  const order = sp.get('order') === 'asc' ? 'asc' : 'desc';
  const limit = Math.min(200, Math.max(1, Number(sp.get('limit') || 50)));
  const offset = Math.max(0, Number(sp.get('offset') || 0));
  const [items, setItems] = useState<ApmExceptionGroup[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const [qDraft, setQDraft] = useState(q);
  const [tagsDraft, setTagsDraft] = useState(tagsRaw);

  useEffect(() => { setQDraft(q); }, [q]);
  useEffect(() => { setTagsDraft(tagsRaw); }, [tagsRaw]);
  useEffect(() => {
    const t = window.setTimeout(() => {
      if (qDraft.trim() !== q) {
        const next = new URLSearchParams(sp);
        if (qDraft.trim()) next.set('q', qDraft.trim()); else next.delete('q');
        next.delete('offset');
        setSp(next, { replace: true });
      }
    }, 300);
    return () => window.clearTimeout(t);
  }, [qDraft, q, sp, setSp]);

  const load = useCallback(() => {
    let alive = true;
    setLoading(true); setErr('');
    const tags = tagsRaw.split(',').map(t => t.trim()).filter(Boolean);
    const body = { from: win, q: q || undefined, service: service || undefined, exceptionType: exceptionType || undefined, tags: tags.length ? tags : undefined, sort: sortKey, order, limit, offset };
    Promise.all([apmApi.listExceptions(body), apmApi.countExceptions(body)])
      .then(([list, count]) => { if (!alive) return; setItems(list.items ?? []); setTotal(count.count ?? list.total ?? 0); })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [win, q, service, exceptionType, tagsRaw, sortKey, order, limit, offset]);
  useEffect(load, [load, tick]);

  const patchParam = (key: string, value: string) => {
    const next = new URLSearchParams(sp);
    if (value) next.set(key, value); else next.delete(key);
    next.delete('offset');
    setSp(next, { replace: true });
  };
  const typeChoices = useMemo(() => [...new Set(items.map(i => i.exception_type).filter(Boolean))], [items]);
  const page = Math.floor(offset / limit) + 1;
  const totalPages = Math.max(1, Math.ceil(total / limit));

  return (
    <div className="page sg-page" data-testid="apm-exceptions-page">
      <TitleRow title={<span className="sg-title">异常</span>} actions={<span className="sg-sub">{total} 个异常分组 · {win}</span>} />
      <div className="queryrow sg-toolbar" data-testid="exceptions-toolbar">
        <input className="input" style={{ width: 260 }} value={qDraft} onChange={e => setQDraft(e.target.value)}
          placeholder="搜索异常消息 / 类型 / 服务" aria-label="搜索异常" data-testid="exceptions-search" />
        <select className="input" value={service} onChange={e => patchParam('service', e.target.value)} aria-label="服务过滤" data-testid="exceptions-service-filter">
          <option value="">全部服务</option>
          {service ? <option value={service}>{service}</option> : null}
        </select>
        <select className="input" value={exceptionType} onChange={e => patchParam('exceptionType', e.target.value)} aria-label="异常类型过滤" data-testid="exceptions-type-filter">
          <option value="">全部类型</option>
          {exceptionType ? <option value={exceptionType}>{exceptionType}</option> : null}
          {typeChoices.filter(t => t !== exceptionType).map(t => <option key={t} value={t}>{t}</option>)}
        </select>
        <input className="input" style={{ width: 160 }} value={tagsDraft} placeholder="标签，逗号分隔"
          aria-label="异常标签过滤" data-testid="exceptions-tags-filter"
          onChange={e => {
            const v = e.target.value; setTagsDraft(v);
            window.setTimeout(() => {
              const next = new URLSearchParams(sp);
              if (v.trim()) next.set('tags', v.trim()); else next.delete('tags');
              next.delete('offset'); setSp(next, { replace: true });
            }, 300);
          }} />
        <select className="input" value={sortKey} aria-label="异常排序字段" data-testid="exceptions-sort"
          onChange={e => patchParam('sort', e.target.value)}>
          <option value="count">按次数</option>
          <option value="first_seen">按首次发生</option>
          <option value="last_seen">按最近发生</option>
        </select>
        <button type="button" className="btn" data-testid="exceptions-sort-order"
          onClick={() => patchParam('order', order === 'desc' ? 'asc' : 'desc')}>
          {order === 'desc' ? '降序 ↓' : '升序 ↑'}
        </button>
        <span className="spacer" />
        <span className="sg-sub">第 {page} / {totalPages} 页</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto' }} data-testid="exceptions-list">
        {loading && items.length === 0 ? <SkeletonRows n={6} /> : err ? (
          <ErrorState msg={err} onRetry={() => setTick(t => t + 1)} hint="POST /api/v1/apm/exceptions/list" />
        ) : items.length === 0 ? (
          <Empty main={q || service || exceptionType ? '当前筛选没有异常' : '当前窗口没有异常'}
            why="调整时间窗、清除筛选，或去服务页确认是否上报错误 span"
            action={<button type="button" className="btn" onClick={() => { setSp(new URLSearchParams(), { replace: true }); }}>清除筛选</button>} />
        ) : (
          <table className="tbl dense" data-testid="exceptions-table">
            <thead><tr><th>异常类型</th><th>消息</th><th>服务 / Span</th><th className="num">次数</th><th>最近发生</th></tr></thead>
            <tbody>
              {items.map(g => (
                <tr key={g.group_id} className="clickable" data-testid={`exception-row-${g.group_id}`} onClick={() => nav(
                  `/apm/exceptions/${encodeURIComponent(g.group_id)}?${g.error_id ? 'errorId=' + encodeURIComponent(g.error_id) + '&' : ''}${g.last_seen_ms ? 'timestamp=' + g.last_seen_ms : ''}`
                )}>
                  <td className="mono" data-testid="exception-row-type">{g.exception_type}</td>
                  <td title={g.exception_message}>{g.exception_message}</td>
                  <td className="mono">{g.service}{g.span_name ? ` / ${g.span_name}` : ''}</td>
                  <td className="num">{g.count}</td>
                  <td>{g.last_seen_ms ? new Date(g.last_seen_ms).toLocaleString('zh-CN', { hour12: false }) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {totalPages > 1 ? (
        <div className="pad row" style={{ gap: 8 }}>
          <button type="button" className="btn" disabled={offset <= 0} onClick={() => {
            const next = new URLSearchParams(sp); next.set('offset', String(Math.max(0, offset - limit))); setSp(next);
          }}>上一页</button>
          <button type="button" className="btn" disabled={offset + limit >= total} onClick={() => {
            const next = new URLSearchParams(sp); next.set('offset', String(offset + limit)); setSp(next);
          }}>下一页</button>
        </div>
      ) : null}
    </div>
  );
}
