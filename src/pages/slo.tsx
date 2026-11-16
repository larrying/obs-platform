import { useUrlState } from '../hooks';
// SLO：命名目标 + 错误预算 + 多窗口燃烧率（对标 Datadog SLO 概览）
import { useEffect, useState } from 'react';
import { agentApi, type ASlo } from '../data/agentApi';
import { Card, Chart, Drawer, Empty, ErrorState, Field, Input, Kpi, Modal, nf, PageWrap, pct, Pill, Select, SkeletonRows, Table, TitleRow, toast } from '../ui';

const W: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];

const STATUS: Record<string, { label: string; state: 'ok' | 'warn' | 'bad' | 'plain' }> = {
  ok: { label: '达标', state: 'ok' },
  warning: { label: '预算告急', state: 'warn' },
  breached: { label: '已破目标', state: 'bad' },
  nodata: { label: '无数据', state: 'plain' },
};

export default function Slo() {
  const [winObj, setWinObj] = useUrlState({ win: '24h' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v });
  const [target, setTarget] = useState(99.9);
  const [s, setS] = useState<ASlo | null>(null);
  const [list, setList] = useState<ASlo[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [dlg, setDlg] = useState(false);
  const [sel, setSel] = useState<ASlo | null>(null);
  const [form, setForm] = useState({ name: '', service: '', query: '', target: '99.9', windowDays: '7', owner: '' });

  const loadList = () => agentApi.slos().then(r => setList(r.slos ?? []));
  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all([agentApi.slo(win, target), loadList()])
      .then(([x]) => { if (alive) { setS(x); setErr(''); } })
      .catch(e => { if (alive) setErr(String((e as Error).message ?? e).replace(/^\d{3}\s*/, '')); })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win, target]);

  const adhocBad = s ? (s.requests > 0 && s.availability < s.target) : false;

  return (
    <PageWrap>
      <TitleRow title="SLO" actions={<>
        <button className="btn btn-primary" onClick={() => setDlg(true)}>+ 新建 SLO</button>
      </>} />
      <div className="queryrow">
        <div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div>
        <select className="btn" style={{ height: 26 }} value={target} onChange={e => setTarget(Number(e.target.value))}>
          {[99, 99.5, 99.9, 99.95].map(t => <option key={t} value={t}>目标 {t}%</option>)}
        </select>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <Card title="目标列表" sub={list.length ? `${list.length} 个 SLO · 状态按错误预算与 1h 燃烧率判定` : '还没有命名 SLO'}>
          {err ? <ErrorState msg={err} onRetry={() => setWin(win)} /> : loading ? <SkeletonRows n={4} /> : list.length === 0 ? (
            <Empty main="还没有 SLO" why="把「某服务可用性 99.9% / 7 天」这类承诺存下来，才能看预算和燃尽"
              action={<button className="btn" onClick={() => setDlg(true)}>新建第一个 SLO</button>} />
          ) : (
            <Table<ASlo>
              rowTone={r => (r.status === 'breached' ? 'bad' : r.status === 'warning' ? 'warn' : undefined)}
              cols={[
                { key: 'name', label: 'SLO', render: r => <span className="row" style={{ gap: 6 }}>{r.name}{r.owner && <span className="dim" style={{ fontSize: 11 }}>@{r.owner}</span>}</span> },
                { key: 'service', label: '范围', render: r => <span className="mono">{r.service || r.query || '全部'}</span> },
                { key: 'target', label: '目标', right: true, render: r => `${r.target}% / ${r.window_days} 天` },
                { key: 'availability', label: '当前可用性', right: true, render: r => pct(Number(r.availability ?? 0), 3) },
                { key: 'budget_left_pct', label: '预算剩余', right: true, render: r => {
                  const b = Number(r.budget_left_pct ?? 0);
                  if (b <= 0) {
                    const over = b <= -100 ? Math.round(Math.abs(b) / 100) : 0;
                    return <span style={{ color: 'var(--bad)' }} title={`预算已耗尽${over ? `（超支 ${over} 倍）` : ''}`}>{over ? `耗尽 ×${over}` : '耗尽'}</span>;
                  }
                  return <span>{pct(b, 1)}</span>;
                } },
                { key: 'burn_1h', label: '燃烧率 1h', right: true, render: r => <Burn v={Number(r.burn_1h ?? 0)} /> },
                { key: 'burn_1d', label: '燃烧率 1d', right: true, render: r => <Burn v={Number(r.burn_1d ?? 0)} /> },
                { key: 'status', label: '状态', render: r => <Pill state={STATUS[r.status ?? '']?.state ?? 'plain'}>{STATUS[r.status ?? '']?.label ?? r.status}</Pill> },
                { key: 'requests', label: '请求', right: true, render: r => nf(Number(r.requests ?? 0)) },
              ]}
              rows={list}
              onRow={r => setSel(r)}
              rowActions={r => <button onClick={async () => {
                if (!window.confirm(`删除 SLO「${r.name}」？`)) return;
                await agentApi.deleteSlo(r.id!); toast('已删除'); loadList();
              }}>删除</button>} />
          )}
        </Card>

        <div style={{ height: 10 }} />
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label={`可用性（${win}）`} value={s ? pct(s.availability, 3) : '—'} tone={adhocBad ? 'bad' : 'neutral'} foot={s ? `目标 ${s.target}% · ${nf(s.requests)} 请求` : ''} actions={false} />
          <Kpi label="错误" value={s ? nf(s.errors) : '—'} tone={s && s.errors ? 'warn' : 'neutral'} actions={false} />
          <Kpi label="错误预算剩余" value={s ? (s.requests === 0 ? '无数据' : s.budget_left_pct <= 0 ? '已耗尽' : pct(s.budget_left_pct, 1)) : '—'} tone={s && s.requests > 0 && s.budget_left_pct <= 0 ? 'bad' : 'neutral'}
            foot={s && s.requests > 0 ? `允许 ${Math.round(s.requests * (1 - s.target / 100))} 条失败` : '窗口内没有请求'} actions={false} />
          <Kpi label="燃烧率（1h）" value={s?.burn_rate != null ? s.burn_rate.toFixed(2) + 'x' : '—'}
            tone={s?.burn_rate != null && s.burn_rate > 6 ? 'bad' : s?.burn_rate != null && s.burn_rate > 1 ? 'warn' : 'neutral'}
            foot=">1 表示预算在加速消耗" actions={false} />
        </div>

        <Card title="预算与燃尽" sub={s ? `窗口 ${win} · 目标 ${s.target}%${s.requests === 0 ? ' · 无数据' : ''}` : ''}>
          {s && s.requests === 0 ? (
            <div className="dim" style={{ fontSize: 12.5, lineHeight: 1.7 }}>
              窗口内没有请求：可用性与预算都无从计算，因此状态为 <Pill state="plain">无数据</Pill>，不会当作达标或破线。
            </div>
          ) : s && (
            <>
              <div className="row" style={{ gap: 8, marginBottom: 8 }}>
                <Pill state={adhocBad ? 'bad' : 'ok'}>{adhocBad ? '已超出目标' : '目标内'}</Pill>
                <span className="dim" style={{ fontSize: 12 }}>可用性 {pct(s.availability, 3)} · 允许失败 {Math.round(s.requests * (1 - s.target / 100))} 条</span>
              </div>
              <div style={{ height: 8, background: 'var(--surface-2)', borderRadius: 4, overflow: 'hidden' }}>
                <div style={{ height: 8, width: `${Math.min(100, Math.max(0, 100 - s.budget_left_pct))}%`, background: adhocBad ? 'var(--bad)' : 'var(--ok)' }} />
              </div>
              <div className="dim" style={{ fontSize: 11, marginTop: 6 }}>已消耗 {pct(Math.min(100, Math.max(0, 100 - s.budget_left_pct)), 1)} 预算</div>
            </>
          )}
        </Card>
      </div>

      {sel && (
        <Drawer title={sel.name ?? 'SLO'} onClose={() => setSel(null)}>
          <div className="pad" style={{ paddingTop: 12 }}>
            <div className="row" style={{ gap: 8, marginBottom: 10 }}>
              <Pill state={STATUS[sel.status ?? '']?.state ?? 'plain'}>{STATUS[sel.status ?? '']?.label ?? sel.status}</Pill>
              <span className="dim">目标 {sel.target}% / {sel.window_days} 天</span>
              <span className="dim">范围 {sel.service || sel.query || '全部'}</span>
            </div>
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label="可用性" value={pct(Number(sel.availability ?? 0), 3)} actions={false} />
              <Kpi label="预算剩余" value={Number(sel.budget_left_pct ?? 0) <= 0 ? '已耗尽' : pct(Number(sel.budget_left_pct ?? 0), 1)} actions={false} />
              <Kpi label="燃烧率 1h" value={`${Number(sel.burn_1h ?? 0).toFixed(2)}x`} actions={false} />
              <Kpi label="请求" value={nf(Number(sel.requests ?? 0))} actions={false} />
            </div>
            {(sel.series ?? []).length > 1 ? (
              <Card title="可用性趋势" sub="每 5 分钟桶">
                <Chart height={160} series={[{
                  name: '可用性 %',
                  points: (sel.series ?? []).map(x => ({ ts: x.ts_ms, value: x.count ? ((x.count - x.errors) / x.count) * 100 : 100 })),
                }] as never} />
              </Card>
            ) : <div className="dim" style={{ fontSize: 12 }}>没有足够数据画趋势</div>}
          </div>
        </Drawer>
      )}

      {dlg && (
        <Modal title="新建 SLO" onClose={() => setDlg(false)} footer={<>
          <button className="btn" onClick={() => setDlg(false)}>取消</button>
          <button className="btn btn-primary" onClick={async () => {
            const t = Number(form.target);
            if (!form.name.trim()) { toast('请填写名称'); return; }
            if (!isFinite(t) || t <= 0 || t >= 100) { toast('目标必须小于 100%'); return; }
            try {
              await agentApi.createSlo({
                name: form.name.trim(), service: form.service.trim(), query: form.query.trim(),
                target: t, window_days: Number(form.windowDays) || 7, owner: form.owner.trim(),
              });
              toast('已创建 SLO'); setDlg(false); setForm({ name: '', service: '', query: '', target: '99.9', windowDays: '7', owner: '' }); loadList();
            } catch (e) { toast('创建失败：' + String((e as Error).message)); }
          }}>创建</button>
        </>}>
          <Field label="名称"><Input value={form.name} onChange={v => setForm({ ...form, name: v })} placeholder="如：客服 Agent 可用性" /></Field>
          <div className="grid2">
            <Field label="服务" hint="留空 = 全部"><Input value={form.service} onChange={v => setForm({ ...form, service: v })} placeholder="cs-agent" /></Field>
            <Field label="负责人"><Input value={form.owner} onChange={v => setForm({ ...form, owner: v })} placeholder="alice" /></Field>
          </div>
          <div className="grid2">
            <Field label="目标" hint="必须 <100%，可用 3 位小数"><Input value={form.target} onChange={v => setForm({ ...form, target: v })} placeholder="99.9" /></Field>
            <Field label="窗口">
              <Select value={form.windowDays} onChange={v => setForm({ ...form, windowDays: v })}
                options={[['7', '滚动 7 天'], ['30', '滚动 30 天'], ['90', '滚动 90 天']]} />
            </Field>
          </div>
          <Field label="附加查询" hint="可选，如 status:error 或 kind:tool"><Input value={form.query} onChange={v => setForm({ ...form, query: v })} placeholder="service:cs-agent" /></Field>
        </Modal>
      )}
    </PageWrap>
  );
}

// 燃烧率着色：>6 红（Datadog 的 fast-burn 阈值），>1 黄
function Burn({ v }: { v: number }) {
  if (!isFinite(v)) return <span className="dim">—</span>;
  const state = v > 6 ? 'var(--bad)' : v > 1 ? 'var(--warn)' : 'var(--t2)';
  return <span style={{ color: state, fontVariantNumeric: 'tabular-nums' }}>{v.toFixed(2)}x</span>;
}
