// 问题详情：概览（趋势小图 + 受影响服务/操作）→ 堆栈 → 关联链路 → 自动诊断 → 处理记录。
// 三层结构对齐 SigNoz Errors：列表做分组，详情先给「出错的那一段栈」和「出事的那条链路」。
// 数据全部来自 /problems/{id}（server/internal/api/problem_detail.go），没有的字段就明说没有。
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { agentApi, type AProblemContext, type ARootCause } from '../data/agentApi';
import { AskAI } from '../components/AskAI';
import { DiagnosisPanel } from '../components/errors/DiagnosisPanel';
import { ErrorStack } from '../components/errors/ErrorStack';
import { RelatedTraces } from '../components/errors/RelatedTraces';
import { Card, Chart, Empty, ErrorState, Field, Input, Kpi, Modal, nf, ms, PageWrap, Pill, Select, SEVERITY_TEXT, SkeletonRows, StatusPill, Table, TabRow, TitleRow, toast, ts } from '../ui';
import { copyText } from '../lib/clipboard';

function fmtHM(ms?: number) { if (!ms) return '—'; const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }

const CAT: Record<string, string> = {
  errors: '错误', latency: '延迟', cost: '成本', quality: '质量', traffic: '流量', saturation: '饱和',
};

export default function ProblemPage() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const [ctx, setCtx] = useState<AProblemContext | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<'服务' | '模型' | '工具'>('服务');
  const [impact, setImpact] = useState<AProblemContext['impact']>([]);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const [ignore, setIgnore] = useState({ open: false, minutes: 60, reason: '' });
  const [openErr, setOpenErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr('');
    agentApi.problemContext(id)
      .then(c => { if (alive) { setCtx(c); setImpact(c.impact ?? []); } })
      .catch(e => { if (alive) setErr(String((e as Error).message ?? e)); })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [id, tick]);

  // 影响面切换维度：沿用问题自己的窗口，不要把用户带回“全局 6h”。
  useEffect(() => {
    if (!ctx) return;
    const field = tab === '服务' ? 'service' : tab === '模型' ? 'model' : 'tool';
    const span = ctx.window ? Math.max(1, Math.round((ctx.window.to_ms - ctx.window.from_ms) / 3_600_000)) : 6;
    const from = `${Math.min(168, Math.max(1, span))}h`;
    let alive = true;
    agentApi.breakdown(from, field)
      .then(r => {
        if (!alive) return;
        setImpact((r.rows ?? []).map(x => ({
          key: String(x.key ?? ''), count: Number(x.count ?? 0), errors: Number(x.errors ?? 0),
          avg_ms: Number(x.avg_ms ?? 0), p95: Number(x.p95 ?? 0), tokens: Number(x.tokens ?? 0),
          cost_usd: Number(x.cost_usd ?? 0), share: 0,
        })));
      }).catch(() => { /* 保留服务维度结果 */ });
    return () => { alive = false; };
  }, [tab, ctx?.problem.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const p = ctx?.problem;
  const rc: ARootCause = ctx?.root_cause ?? {};
  const series = useMemo(() => {
    const eq = (k: 'count' | 'errors') => (ctx?.series ?? []).map(s => ({ ts: s.ts_ms, value: Number(s[k] ?? 0) }));
    const out = [
      { name: '错误数', points: eq('errors') },
      { name: '请求数', points: eq('count') },
    ];
    const b = rc.baseline;
    if (b?.current?.length) out.push({ name: '本期错误', points: b.current.map(x => ({ ts: x.ts_ms, value: x.v })) });
    if (b?.baseline?.length) out.push({ name: '上期基线', points: b.baseline.map(x => ({ ts: x.ts_ms, value: x.v })) });
    return out.filter(x => x.points.length > 0);
  }, [ctx, rc.baseline]);

  // 堆栈块只展示真的上报了栈的聚类（按次数排序取前 3），没有栈就由 ErrorStack 明说没有。
  const stacks = useMemo(() => (ctx?.exceptions ?? []).filter(e => (e.stack_trace ?? '').trim()).slice(0, 3), [ctx?.exceptions]);
  // 失败操作：来自上报样本的 span name（后端异常聚类带的 span_name），没有就不编。
  const ops = useMemo(() => {
    const m = new Map<string, { name: string; count: number; trace_id?: string; span_id?: string }>();
    for (const e of ctx?.exceptions ?? []) {
      const name = (e.span_name ?? '').trim();
      if (!name) continue;
      const cur = m.get(name) ?? { name, count: 0 };
      cur.count += Number(e.count ?? 0);
      if (!cur.trace_id && e.trace_id) { cur.trace_id = e.trace_id; cur.span_id = e.span_id; }
      m.set(name, cur);
    }
    return Array.from(m.values()).sort((a, b) => b.count - a.count).slice(0, 6);
  }, [ctx?.exceptions]);
  const errTotal = (ctx?.errors ?? []).reduce((a, e) => a + e.count, 0);
  // 后端对不存在的 ID 返回 404（problem_detail.go:handleProblemDetail），这是「链接失效」而不是接口故障。
  const notFound = /^404\b/.test(err);

  return (
    <PageWrap>
      <TitleRow
        crumb={<button className="btn btn-ghost" onClick={() => nav('/problems')}>错误追踪 ›</button>}
        title={<span className="row" style={{ gap: 8 }}>{p ? p.title : '错误详情'}{p && <StatusPill status={p.status} />}
          {p && rc.summary && <span className="dim" style={{ fontSize: 12, fontWeight: 400, marginLeft: 4 }}>{CAT[rc.category ?? ''] ?? rc.category} · {rc.summary}</span>}
        </span>}
          actions={p && <>
          <button className="btn btn-ghost" title="复制这个错误的深链（含问题 ID，可直接贴给别人）"
            onClick={() => { void copyText(location.href).then(ok => toast(ok ? '已复制链接' : '复制失败：请手动选中地址栏链接')); }}>复制链接</button>
          <button className="btn" disabled={busy} onClick={async () => {
            const who = window.prompt('指派给（用户名）', p.assignee || '');
            if (!who) return;
            setBusy(true);
            try { await agentApi.assignProblem(p.id, who); toast('已指派给 ' + who); setCtx(c => c ? { ...c, problem: { ...c.problem, assignee: who } } : c); }
            catch (e) { toast('指派失败：' + String((e as Error).message)); }
            finally { setBusy(false); }
          }}>{ctx?.problem.assignee ? `负责人 ${ctx.problem.assignee}` : '指派'}</button>
          <button className="btn" disabled={busy} onClick={() => setIgnore({ open: true, minutes: 60, reason: '' })}>忽略</button>
          <button className="btn" onClick={() => nav(`/traces?filter=${encodeURIComponent(ctx?.queries.errors ?? 'status:error')}`)}>看错误链路</button>
          <button className="btn" disabled={busy} onClick={async () => {
            setBusy(true);
            try { await agentApi.ackProblem(p.id); toast('已确认'); setCtx(c => (c ? { ...c, problem: { ...c.problem, status: 'ack' } } : c)); }
            catch (e) { toast('确认失败：' + String((e as Error).message)); }
            finally { setBusy(false); }
          }}>确认</button>
          <button className="btn btn-primary" disabled={busy} onClick={async () => {
            setBusy(true);
            try { await agentApi.closeProblem(p.id); toast('已关闭'); setCtx(c => (c ? { ...c, problem: { ...c.problem, status: 'closed' } } : c)); }
            catch (e) { toast('关闭失败：' + String((e as Error).message)); }
            finally { setBusy(false); }
          }}>关闭</button>
        </>}
      />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {loading && <Card title="错误详情"><SkeletonRows n={6} /></Card>}
        {!loading && notFound && (
          <Card title="找不到这个错误">
            <Empty main="找不到这个错误"
              why={`当前问题列表里没有 ID 为「${id}」的错误：它可能已被清理，或这条链接来自别的环境`}
              action={<div className="row" style={{ gap: 8 }}>
                <button className="btn" onClick={() => nav('/problems')}>返回异常</button>
                <button className="btn btn-ghost" onClick={() => setTick(t => t + 1)}>重新加载</button>
              </div>} />
          </Card>
        )}
        {!loading && !notFound && err && <Card title="加载失败"><ErrorState msg={err} onRetry={() => setTick(t => t + 1)} hint="问题详情接口超时或不可用" /></Card>}
        {!loading && !err && !p && <Card title="错误详情"><Empty main="找不到这个错误" why="它可能已被关闭并清理，或链接里的 ID 不对" action={<button className="btn" onClick={() => nav('/problems')}>返回异常</button>} /></Card>}
        {!loading && p && ctx && (
          <>
            {p.status === 'ignored' && (
              <div className="banner-warn" style={{ marginBottom: 10 }}>
                已忽略{p.ignore_until_ms ? `到 ${new Date(p.ignore_until_ms).toLocaleString('zh-CN', { hour12: false })}` : '（永久）'}
                {p.ignore_reason ? ` · 原因：${p.ignore_reason}` : ''} · 到点后自动回到错误列表
              </div>
            )}

            {/* ① 概览：级别 / 症状 / 影响面 / 窗口 + 次数趋势小图 */}
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label="级别" value={SEVERITY_TEXT[p.severity]?.label ?? p.severity} tone={p.severity === 'critical' ? 'bad' : p.severity === 'warning' ? 'warn' : 'neutral'} />
              <Kpi label="症状" value={CAT[rc.category ?? ''] ?? rc.category ?? '—'} foot={rc.symptom ?? ''} />
              <Kpi label="影响面" value={rc.root_entity?.name ?? p.service ?? '—'} foot={rc.root_entity ? `根因在 ${rc.root_entity.type}` : '未定位到实体'} />
              <Kpi label="窗口" value={fmtHM(ctx.window?.from_ms)} foot={`至 ${fmtHM(ctx.window?.to_ms)} · ${nf(rc.requests ?? 0)} 请求 / ${nf(rc.errors ?? 0)} 失败`} />
            </div>

            <div style={{ marginBottom: 10 }}>
              <Card title="错误趋势" sub="窗口内错误数与请求数（虚线/叠加为上期基线，如后端给出）">
                {series.length > 0
                  ? <Chart height={140} series={series} range={ctx.window ? { from: ctx.window.from_ms, to: ctx.window.to_ms } : undefined} />
                  : <Empty main="窗口内没有采样点" why="问题窗口内没有 1 分钟粒度的汇总数据，趋势不可用；下面的链路与堆栈仍然有效。" />}
              </Card>
            </div>

            {/* ② 受影响服务 / 操作 */}
            <div style={{ marginBottom: 10 }}>
              <Card title="受影响服务 / 操作" sub="点行按该维度下钻链路；操作取自失败样本的 span" right={
                <TabRow tabs={[['服务', '服务'], ['模型', '模型'], ['工具', '工具']]} value={tab} onChange={v => setTab(v as '服务' | '模型' | '工具')} />
              }>
                <Table<AProblemContext['impact'][number]> dense
                  rowTone={r => (r.errors ? 'bad' : 'ok') as 'bad' | 'ok'}
                  cols={[
                    { key: 'key', label: tab === '服务' ? '服务' : tab === '模型' ? '模型' : '工具', render: (r: any) => <span className="row" style={{ gap: 6 }}><span className="mono">{r.key || r.name || '—'}</span>{r.is_root && <Pill state="bad">根因</Pill>}{r.issue && <span className="dim" style={{ fontSize: 11 }}>{r.issue}</span>}</span> },
                    { key: 'count', label: '请求', right: true, sortable: true, render: r => nf(r.count) },
                    { key: 'errors', label: '错误', right: true, sortable: true, render: r => (r.errors ? <span style={{ color: 'var(--bad)' }}>{nf(r.errors)}</span> : '0') },
                    { key: 'p95', label: 'P95', right: true, sortable: true, render: r => ms(r.p95) },
                    { key: 'rate', label: '错误率', right: true, render: (r: any) => (r.count ? `${((r.errors / r.count) * 100).toFixed(1)}%` : '—') },
                  ]}
                  rows={((rc.impact?.length
                    ? rc.impact.filter(r => r.type === (tab === '服务' ? 'service' : tab === '模型' ? 'model' : 'tool'))
                      .map(r => ({ key: r.name, count: r.requests, errors: r.errors, p95: r.p95_ms, is_root: r.is_root, issue: r.issue }))
                    : impact) as never)}
                  onRow={r => nav(`/traces?filter=${encodeURIComponent(`${tab === '服务' ? 'service' : tab === '模型' ? 'model' : 'tool'}:${r.key}`)}`)} />
                <div className="row" style={{ gap: 6, marginTop: 10, flexWrap: 'wrap' }} data-testid="problem-ops">
                  <span className="dim" style={{ fontSize: 11.5 }}>失败操作</span>
                  {ops.length > 0
                    ? ops.map(o => (
                      <button key={o.name} className="linkbtn" style={{ height: 22, fontSize: 11.5 }}
                        title={o.trace_id ? '打开这条操作失败时的样例链路' : '样本链路未上报'}
                        disabled={!o.trace_id}
                        onClick={() => o.trace_id && nav('/trace/' + o.trace_id + (o.span_id ? '?span=' + o.span_id : ''))}>
                        <span className="mono">{o.name}</span> · {nf(o.count)} 次
                      </button>
                    ))
                    : <span className="dim" style={{ fontSize: 11.5 }}>窗口内没有采到带操作名（span name）的失败样本</span>}
                </div>
              </Card>
            </div>

            {/* ③ 堆栈：有栈折叠展示，没上报就直说 */}
            <div style={{ marginBottom: 10 }}>
              <Card title="堆栈" sub={stacks.length > 0
                ? `${stacks.length} 类异常上报了栈 · 折叠展示，可展开全部`
                : '窗口内的异常没有上报 stacktrace'}>
                {stacks.length > 0 ? stacks.map(e => (
                  <div key={`${e.type}|${e.message}`} className="err-item" data-testid="problem-stack-row">
                    <div className="err-head" style={{ cursor: 'default' }}>
                      <span className="mono err-type" title={e.type}>{e.type}</span>
                      <span className="err-msg" title={e.message}>{e.message}</span>
                      {e.service && <span className="dim">{e.service}</span>}
                      {e.span_name && <span className="dim mono" title="失败操作（span name）">{e.span_name}</span>}
                      <span className="err-count">{nf(e.count)} 次</span>
                      {e.trace_id && (
                        <button className="linkbtn" style={{ height: 22, fontSize: 11.5 }}
                          onClick={() => nav('/trace/' + e.trace_id + (e.span_id ? '?span=' + e.span_id : ''))}>打开链路</button>
                      )}
                    </div>
                    <div className="err-body" style={{ paddingLeft: 12 }}>
                      <ErrorStack stack={e.stack_trace} />
                      {e.attributes && Object.keys(e.attributes).length > 0 && (
                        <div className="err-attrs">
                          {Object.entries(e.attributes).slice(0, 6).map(([k, v]) => (
                            <div key={k} className="err-attr">
                              <span className="mono dim">{k}</span>
                              <span className="mono">{String(v).slice(0, 120)}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )) : (
                  <ErrorStack emptyHint={(ctx.exceptions ?? []).length > 0
                    ? `窗口内 ${ctx.exceptions.length} 类异常都没有 exception.stacktrace / error.stack 属性；展开下方「异常聚类」可看失败属性，或点关联链路看失败的那一步`
                    : '问题窗口内没有采到异常聚类；可点关联链路定位失败的那一步'} />
                )}
              </Card>
            </div>

            {/* ④ 关联链路：点行深链到 #/trace/<id> */}
            <div style={{ marginBottom: 10 }}>
              <Card title="关联链路" sub={`窗口内 ${(ctx.traces ?? []).length} 条采样（错误链路优先，其次最慢），点行打开链路瀑布`} right={
                <button className="btn btn-ghost" onClick={() => nav('/problems/compare?ids=' + p.id)}>对比其它问题</button>
              }>
                <div data-testid="problem-traces">
                  <RelatedTraces traces={ctx.traces ?? []} query={ctx.queries?.errors} />
                </div>
              </Card>
            </div>

            {/* ⑤ 自动诊断（原本挂在错误列表页标题上的那块，移到详情） */}
            <div style={{ marginBottom: 10 }}>
              <Card title="自动诊断" sub="规则引擎 + 根因分析" right={
                <AskAI compact label="让 AI 诊断"
                  entity={{ kind: '问题', label: p.title.slice(0, 18), to: '/problems/' + p.id }}
                  prompt={`问题「${p.title}」（${p.service}，${p.severity}）的根因是什么？先做什么能止血？`}
                  facts={{ chips: [`${nf(errTotal)} 次失败`, `${(ctx.exceptions ?? []).length} 类异常`, `${(ctx.traces ?? []).length} 条采样链路`] }} />
              }>
                <DiagnosisPanel problem={p} rc={rc} queries={ctx.queries ?? {}}
                  stats={{ errors: errTotal, clusters: (ctx.exceptions ?? []).length, traces: (ctx.traces ?? []).length, p95: (ctx.impact ?? [])[0]?.p95 ?? 0 }} />
              </Card>
            </div>

            {(ctx.exceptions ?? []).length > 0 && (
              <div style={{ marginBottom: 10 }}>
                <Card title="异常聚类" sub={`${ctx.exceptions.length} 类 · 点一行展开栈帧与属性`}>
                  {ctx.exceptions.map((e, i) => {
                    const key = `${e.type}|${e.message}`;
                    const open = openErr === key;
                    return (
                      <div key={key + i} className="err-item">
                        <div className={'err-head' + (open ? ' open' : '')} onClick={() => setOpenErr(open ? null : key)}>
                          <span className="err-caret">{open ? '▾' : '▸'}</span>
                          <span className="mono err-type">{e.type}</span>
                          <span className="err-msg">{e.message}</span>
                          <span className="dim">{e.service}</span>
                          <span className="err-count">{nf(e.count)} 次</span>
                          <span className="dim mono">{ts(e.last_ms).slice(11, 19)}</span>
                        </div>
                        {open && (
                          <div className="err-body">
                            <div className="err-kv">
                              <span className="dim">样本 span</span>
                              <span className="mono">{e.span_name || '—'}{e.span_id ? ` · ${e.span_id.slice(0, 12)}` : ''}</span>
                              {e.trace_id && (
                                <button className="linkbtn" style={{ height: 22, fontSize: 11.5 }}
                                  onClick={() => nav('/trace/' + e.trace_id + (e.span_id ? '?span=' + e.span_id : ''))}>打开链路</button>
                              )}
                              <span className="spacer" />
                            </div>
                            <ErrorStack stack={e.stack_trace} />
                            {e.attributes && Object.keys(e.attributes).length > 0 && (
                              <div className="err-attrs">
                                {Object.entries(e.attributes).slice(0, 10).map(([k, v]) => (
                                  <div key={k} className="err-attr">
                                    <span className="mono dim">{k}</span>
                                    <span className="mono">{String(v).slice(0, 120)}</span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </Card>
              </div>
            )}

            {rc.first_bad && (
              <div style={{ marginBottom: 10 }}>
                <div className="first-bad">
                  <span>首个异常 span</span>
                  <span className="mono">{rc.first_bad.error_type}</span>
                  <span className="mono">{rc.first_bad.service}</span>
                  <span className="dim">{fmtHM(rc.first_bad.start_ms)}</span>
                  <button className="linkbtn" style={{ height: 24, fontSize: 11.5 }} onClick={() => nav('/trace/' + rc.first_bad!.trace_id + '?span=' + (rc.first_bad!.span_id ?? ''))}>跳到出事的那一步</button>
                </div>
              </div>
            )}

            <Card title="处理时间线" sub="打开、确认、指派、忽略、备注都会记在这里">
              {(() => {
                let evs: { ts_ms: number; kind: string; actor?: string; message: string }[] = [];
                try { evs = JSON.parse(p.events ?? '[]'); } catch { evs = []; }
                if (!evs.length) return <Empty main="还没有处理记录" why="确认/指派/忽略/备注后会自动生成" />;
                return (
                  <div className="timeline">
                    {evs.slice().sort((a, b) => b.ts_ms - a.ts_ms).map((e, i) => (
                      <div key={i} className={'tl-row ' + (e.kind || '')}>
                        <span className="tl-dot" />
                        <span className="tl-time mono">{new Date(e.ts_ms).toLocaleString('zh-CN', { hour12: false })}</span>
                        <span className="tl-msg">{e.message}</span>
                        {e.actor && <span className="tl-actor">{e.actor}</span>}
                      </div>
                    ))}
                  </div>
                );
              })()}
            </Card>

            <div style={{ height: 10 }} />
            <Card title="备注" sub="处理过程会写审计">
              <div className="row" style={{ gap: 8 }}>
                <input className="input" value={comment} onChange={e => setComment(e.target.value)} placeholder="记录处理结论…" />
                <button className="btn btn-primary" disabled={!comment.trim() || busy} onClick={async () => {
                  setBusy(true);
                  try { await agentApi.commentProblem(p.id, comment.trim()); toast('已提交'); setComment(''); }
                  catch (e) { toast('提交失败：' + String((e as Error).message)); }
                  finally { setBusy(false); }
                }}>提交</button>
              </div>
            </Card>
          </>
        )}
        {ignore.open && (
          <Modal title="忽略问题" onClose={() => setIgnore({ open: false, minutes: 60, reason: '' })}
            footer={<>
              <button className="btn" onClick={() => setIgnore({ open: false, minutes: 60, reason: '' })}>取消</button>
              <button className="btn btn-primary" onClick={async () => {
                try {
                  if (!p) return;
                  await agentApi.ignoreProblem(p.id, ignore.minutes, ignore.reason || '手动忽略');
                  toast('已忽略');
                  setIgnore({ open: false, minutes: 60, reason: '' });
                  setCtx(c => c ? { ...c, problem: { ...c.problem, status: 'ignored', ignore_until_ms: Date.now() + ignore.minutes * 60000, ignore_reason: ignore.reason } } : c);
                } catch (e) { toast('忽略失败：' + String((e as Error).message)); }
              }}>忽略</button>
            </>}>
            <Field label="忽略时长">
              <Select value={String(ignore.minutes)} onChange={v => setIgnore(x => ({ ...x, minutes: Number(v) }))}
                options={[['60', '1 小时'], ['1440', '1 天'], ['10080', '1 周'], ['525600', '永久']]} />
            </Field>
            <Field label="原因（写入时间线）"><Input value={ignore.reason} onChange={v => setIgnore(x => ({ ...x, reason: v }))} placeholder="例如：已知问题，等上游修复" /></Field>
          </Modal>
        )}
      </div>
    </PageWrap>
  );
}
