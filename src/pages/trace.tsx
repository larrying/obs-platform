import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AskAI } from '../components/AskAI';
import { IOPreview } from '../components/IOPreview';
import { agentApi, apiMissing, type AEvalConfig, type ASpan, type ATraceDetail } from '../data/agentApi';
import { apmApi } from '../data/apmApi';
import { correctionsApi, type OutputCorrection } from '../data/aiExtrasApi';
import { errText } from '../hooks';
import { copyText } from '../lib/clipboard';
import { scoreLabelText } from '../lib/scores';
import { enqueueFeedback } from '../lib/annotations';
import { Card, Empty, exportCsv, KIND_COLOR, Modal, ms, nf, PageWrap, Pill, serviceColor, SkeletonRows, Table, TabRow, TagChip, TitleRow, toast, ts, tsFull, usd, Waterfall } from '../ui';
import type { Span } from '../types';
import { FlameView, TraceStatsView } from '../components/TraceStats';
import { EntityChip } from '../components/EntityChip';
import { ensureLlmTraceFilter, serviceDetailPath, traceListPath, type SurfaceProfile } from '../lib/surfaceRoutes';
import { SpanAttributes } from '../components/traces/span/SpanAttributes';
import { SpanEvents, spanEventsOf } from '../components/traces/span/SpanEvents';
import { SpanLinks } from '../components/traces/span/SpanLinks';
import { SpanComments } from '../components/comments/SpanComments';
import { parseSpanTab, SpanTabRow, type SpanTabKey } from '../components/traces/span/SpanPanelTabs';
import { TraceGraphView } from '../components/traces/graph/TraceGraphView';
import type { GraphSpan } from '../components/traces/graph/layout';

const KIND_OK = ['llm', 'tool', 'agent', 'chain', 'db', 'cache', 'mq', 'rpc', 'entry', 'retriever', 'embedding'];

/**
 * 瀑布行首的 kind 标签：优先用后端的语义 kind（llm/tool/retriever…），
 * 语义只到 "other" 时再看 OTel span_kind + 属性：
 *   client + db.namespace=redis → cache；client + db.namespace → db；client + peer.service → rpc。
 * 否则「数据库调用 / 外部调用」在瀑布里都显示成 INTERNAL，看不出这是一次出站 IO。
 */
function displayKind(s: ASpan): Span['kind'] {
  if (KIND_OK.includes(s.kind)) return s.kind as Span['kind'];
  const sk = String(s.span_kind ?? '').toLowerCase();
  const attrs = (s.attributes ?? {}) as Record<string, unknown>;
  // 与后端 /services/{name}/calls 同一口径：先看 db.system，再看兼容的 db.namespace。
  // 只上报 db.system 的客户端 span 以前会显示成 INTERNAL，和服务调用列表对不上。
  const sys = String(attrs['db.system'] ?? '').toLowerCase();
  const ns = String(attrs['db.namespace'] ?? '').toLowerCase();
  if (sk === 'client' || s.kind === 'other') {
    if (sys === 'redis' || (!sys && ns === 'redis')) return 'cache';
    if (sys || ns) return 'db';
    if (sk === 'client' && (attrs['peer.service'] || attrs['net.peer.name'])) return 'rpc';
  }
  return 'internal';
}

function Ruler({ total }: { total: number }) {
  const nice = (v: number) => {
    if (!(v > 0)) return 1;
    const mag = Math.pow(10, Math.floor(Math.log10(v)));
    const n = v / mag;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
  };
  const step = nice(total / 5);
  return (
    <div className="wf-ruler">
      {Array.from({ length: Math.floor(total / step) + 1 }).map((_, i) => (
        <span key={i} style={{ left: `${(i * step / total) * 100}%`, transform: i === 0 ? 'none' : 'translateX(-50%)' }}>
          {i * step}{i === Math.floor(total / step) ? ' ms' : ''}
        </span>
      ))}
    </div>
  );
}

function nf404(err: string): boolean { return /not found|404/i.test(err); }

/**
 * 从 span 属性里把 prompt 取成纯文本：gen_ai.prompt 可能是字符串、消息数组或 {role,content}。
 * 只认识 content/text/value/parts 这几个装正文的字段，认不出来就原样 JSON 化（不漏信息）。
 */
function attrText(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(attrText).filter(Boolean).join('\n');
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const inner = o.content ?? o.text ?? o.value ?? o.parts;
    if (inner !== undefined) return attrText(inner);
    try { return JSON.stringify(v); } catch { return String(v); }
  }
  return String(v);
}

/**
 * 这条链路拿去 Playground 试跑的 prompt 与模型（C5）。
 * 「最相关 LLM span」= 时间上第一个带输入的 llm span：用户真实提问在它上面，
 * 后面那些 llm span 的输入往往是工具结果/多轮上下文，拿它们复现不了这次调用。
 */
function playgroundSeed(spans: ASpan[]): { prompt: string; model: string } {
  const llm = spans.filter(s => s.kind === 'llm').sort((a, b) => a.start_ms - b.start_ms);
  for (const s of llm) {
    const attrs = (s.attributes ?? {}) as Record<string, unknown>;
    const text = (s.input_preview ?? '').trim() || attrText(attrs['gen_ai.prompt']).trim();
    if (text) return { prompt: text, model: s.model || attrText(attrs['gen_ai.request.model']) };
  }
  return { prompt: '', model: '' };
}

// ---------- A13 人工评分（Span 级） ----------
// 量表跟着评估器配置走（A1 的 scale）：数值=滑块+数字框、分类=下拉、布尔=是/否。
// 分数在接口里只有一个数值字段，所以分类值按选项顺序折算（第 1 项 = 1.00 … 最后一项 = 0.00），
// label 保留分类名；布尔 1/0 对应 是/否。数值结论沿用模型 judge 的分档，读法与自动评分一致。
type SMKind = 'numeric' | 'categorical' | 'boolean';
const SCALE_TEXT: Record<SMKind, string> = { numeric: '数值', categorical: '分类', boolean: '布尔' };

/** 一条评分（/traces/{id}/evaluations；人工评分的 source=human，带 id 可删） */
interface SpanEval { id?: number; evaluator: string; score: number; label: string; reasoning?: string; span_id?: string; threshold?: number; source?: string }

function scaleOf(ev?: AEvalConfig): { kind: SMKind; categories: string[] } {
  const kind = ev?.scale?.kind === 'categorical' ? 'categorical' : ev?.scale?.kind === 'boolean' ? 'boolean' : 'numeric';
  return { kind, categories: ev?.scale?.categories ?? [] };
}

function labelForScore(score: number): string {
  if (score >= 0.85) return 'good';
  if (score >= 0.7) return 'acceptable';
  if (score >= 0.4) return 'weak';
  return 'bad';
}

function ManualScoreForm({ traceId, spanId, onSaved }: { traceId: string; spanId: string; onSaved: () => void }) {
  const [evs, setEvs] = useState<AEvalConfig[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'missing' | 'error'>('loading');
  const [loadErr, setLoadErr] = useState('');
  const [name, setName] = useState('');
  const [num, setNum] = useState('1');
  const [cat, setCat] = useState('');
  const [bool, setBool] = useState('1');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    setState('loading');
    agentApi.evaluatorConfigs()
      .then(r => {
        if (!alive) return;
        const list = r.evaluators ?? [];
        setEvs(list);
        setName(prev => (prev && list.some(x => x.name === prev) ? prev : (list[0]?.name ?? '')));
        setState('ready');
      })
      .catch(e => {
        if (!alive) return;
        if (apiMissing(e)) setState('missing');
        else { setState('error'); setLoadErr(errText(e)); }
      });
    return () => { alive = false; };
  }, []);

  const ev = evs.find(x => x.name === name);
  const { kind: rawKind, categories } = scaleOf(ev);
  // 分类评估器还没配分类值时退回数值控件（否则下拉是空的，submit 会算出无意义的分）
  const kind: SMKind = rawKind === 'categorical' && categories.length === 0 ? 'numeric' : rawKind;
  const catValue = categories.includes(cat) ? cat : (categories[0] ?? '');

  // 分类/布尔分都按 label 存（后端以 label 为准），选项顺序折算：第 1 项 = 1.00 … 最后一项 = 0.00
  const ordinal = (v: string): number => {
    const i = Math.max(0, categories.indexOf(v));
    return categories.length <= 1 ? 1 : (categories.length - 1 - i) / (categories.length - 1);
  };
  const scoreOf = (): { score: number; label: string } => {
    if (kind === 'categorical') return { score: ordinal(catValue), label: catValue };
    if (kind === 'boolean') {
      if (categories.length) return { score: ordinal(catValue), label: catValue };
      // 没有配分类值的布尔评估器后端只认 true/false（是/否在按钮上，label 走线上取值）
      return bool === '1' ? { score: 1, label: 'true' } : { score: 0, label: 'false' };
    }
    const v = Math.min(1, Math.max(0, Number(num) || 0));
    return { score: v, label: labelForScore(v) };
  };
  const draft = scoreOf();
  const humanLabel = draft.label === 'true' ? '是' : draft.label === 'false' ? '否' : draft.label;

  const submit = async () => {
    if (!name) return;
    setBusy(true);
    try {
      await agentApi.createScore({ trace_id: traceId, span_id: spanId, evaluator: name, score: draft.score, label: draft.label,
        ...(note.trim() ? { reasoning: note.trim() } : {}) });
      toast('已保存人工评分');
      setNote('');
      onSaved();
    } catch (e) {
      toast(apiMissing(e) ? '评分接口暂未就绪（501）' : '保存失败：' + errText(e));
    } finally { setBusy(false); }
  };

  return (
    <div style={{ marginTop: 12, borderTop: '1px solid var(--line)', paddingTop: 10 }}>
      <div className="row" style={{ gap: 8, marginBottom: 8 }}>
        <b style={{ fontSize: 12.5 }}>人工评分</b>
        <span className="dim" style={{ fontSize: 11.5 }}>给当前 span 打分 · 量表来自评估器配置</span>
      </div>
      {state === 'missing' ? (
        <div className="dim" style={{ fontSize: 12 }}>评分功能暂未启用，稍后刷新再试。</div>
      ) : state === 'error' ? (
        <div className="field-error">评估器列表加载失败：{loadErr}</div>
      ) : state === 'loading' ? (
        <SkeletonRows n={1} />
      ) : evs.length === 0 ? (
        <div className="dim" style={{ fontSize: 12 }}>还没有评估器配置，无法人工打分（先在「评估器」页启用评估器）。</div>
      ) : (
        <div style={{ display: 'grid', gap: 8, maxWidth: 660 }}>
          <div className="row" style={{ gap: 8 }}>
            <span className="dim" style={{ fontSize: 11.5, width: 48 }}>评估器</span>
            <select className="btn" style={{ height: 28, minWidth: 220 }} value={name} title="选择评估器" onChange={e => setName(e.target.value)}>
              {evs.map(x => <option key={x.name} value={x.name}>{x.name}（{SCALE_TEXT[scaleOf(x).kind]}）</option>)}
            </select>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <span className="dim" style={{ fontSize: 11.5, width: 48 }}>评分</span>
            {kind === 'numeric' && <>
              <input type="range" min={0} max={1} step={0.01} value={Number(num)} title="拖动打分（0–1）"
                style={{ width: 220 }} onChange={e => setNum(e.target.value)} />
              <input className="input" type="number" min={0} max={1} step={0.01} value={num} title="直接输入 0–1"
                style={{ width: 76, height: 28 }} onChange={e => setNum(e.target.value)} />
            </>}
            {kind === 'categorical' && (
              <select className="btn" style={{ height: 28, minWidth: 200 }} value={catValue} title="选择分类值" onChange={e => setCat(e.target.value)}>
                {categories.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            )}
            {kind === 'boolean' && (categories.length > 0 ? (
              <select className="btn" style={{ height: 28, minWidth: 200 }} value={catValue} title="选择取值" onChange={e => setCat(e.target.value)}>
                {categories.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            ) : (
              <div className="seg" style={{ height: 28 }}>
                <button className={bool === '1' ? 'on' : ''} onClick={() => setBool('1')}>是</button>
                <button className={bool === '0' ? 'on' : ''} onClick={() => setBool('0')}>否</button>
              </div>
            ))}
          </div>
          <div className="row" style={{ gap: 8 }}>
            <span className="dim" style={{ fontSize: 11.5, width: 48 }}>备注</span>
            <input className="input" style={{ height: 28, flex: 1 }} maxLength={500} value={note}
              placeholder="为什么给这个分（可选，最多 500 字）" onChange={e => setNote(e.target.value)} />
          </div>
          <div className="row" style={{ gap: 8 }}>
            <span style={{ width: 48 }} />
            <button className="btn btn-primary" disabled={busy || !name}
              title={!name ? '先选择一个评估器' : '提交这条人工评分（source=human）'} onClick={submit}>
              {busy ? '提交中…' : '提交人工评分'}
            </button>
            <span className="dim" style={{ fontSize: 11.5 }}>写为 {humanLabel} · 分数 {draft.score.toFixed(2)}</span>
          </div>
        </div>
      )}
    </div>
  );
}

export default function TracePage({ profile = 'apm' }: { profile?: SurfaceProfile } = {}) {
  const params = useParams();
  const id = params.traceId ?? params.id ?? '';
  const [sp, setSp] = useSearchParams();
  const nav = useNavigate();
  const [d, setD] = useState<ATraceDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  // span 侧栏的 tab 跟着 URL 走（?spanTab=overview|attributes|events|links|io|sc）：刷新和分享都停在
  // 同一个 tab。普通链路默认概览；LLM 链路默认直接看「输入/输出」（Langfuse 的 trace detail
  // 默认就是 IO 预览），默认 tab 不写进 URL，链接保持干净。
  const isLlmView = profile === 'llm';
  const defaultSpanTab: SpanTabKey = isLlmView ? 'io' : 'overview';
  const spanTab = parseSpanTab(sp.get('spanTab') ?? defaultSpanTab);
  const setSpanTab = (k: SpanTabKey) => {
    const next = new URLSearchParams(sp);
    if (k === defaultSpanTab) next.delete('spanTab'); else next.set('spanTab', k);
    setSp(next, { replace: true });
  };
  const [view, setViewState] = useState(() => {
    const q = sp.get('view') || (sp.get('tab') === 'thread' ? 'thread' : '');
    return ['waterfall', 'span', 'stats', 'flame', 'graph', 'evals', 'comments', 'thread'].includes(q) ? q : 'waterfall';
  });
  const setView = (v: string) => {
    setViewState(v);
    const next = new URLSearchParams(sp);
    if (v === 'waterfall') next.delete('view'); else next.set('view', v);
    if (v === 'thread') next.delete('tab'); else next.delete('tab');
    setSp(next, { replace: true });
  };
  const [threadItems, setThreadItems] = useState<ASpan[]>([]);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadErr, setThreadErr] = useState('');
  const [threadTotal, setThreadTotal] = useState(0);
  useEffect(() => {
    if (view !== 'thread' || !id) return;
    let alive = true;
    setThreadLoading(true); setThreadErr('');
    apmApi.traceThread(id, { limit: 200 })
      .then(r => { if (alive) { setThreadItems((r.items ?? []) as unknown as ASpan[]); setThreadTotal(r.total ?? 0); } })
      .catch(e => { if (alive) setThreadErr(errText(e)); })
      .finally(() => { if (alive) setThreadLoading(false); });
    return () => { alive = false; };
  }, [id, view]);
  const [evals, setEvals] = useState<SpanEval[]>([]);
  const [corrections, setCorrections] = useState<OutputCorrection[]>([]);
  const [corrEdit, setCorrEdit] = useState<{ spanId: string; field: 'input' | 'output'; original: string; corrected: string; note: string } | null>(null);
  const [corrBusy, setCorrBusy] = useState(false);
  const reloadCorrections = useCallback(() => {
    if (!id) return;
    correctionsApi.list(id).then(r => setCorrections(r.corrections ?? [])).catch(() => { /* 纠错加载失败不阻塞链路查看 */ });
  }, [id]);
  useEffect(() => { reloadCorrections(); }, [reloadCorrections]);
  const [sel, setSel] = useState<Span | null>(null);
  // 详情面板宽度：对标 Langfuse 的树 + IO 预览双栏；宽度持久化，窄屏自动改为上下堆叠。
  const DETAIL_W_KEY = 'obs:trace.detailW';
  const DEFAULT_DETAIL_W = 480;
  const [detailW, setDetailW] = useState(() => {
    const v = Number(localStorage.getItem(DETAIL_W_KEY));
    return Number.isFinite(v) && v >= 320 && v <= 900 ? v : DEFAULT_DETAIL_W;
  });
  const resetDetailWidth = () => {
    setDetailW(DEFAULT_DETAIL_W);
    try { localStorage.setItem(DETAIL_W_KEY, String(DEFAULT_DETAIL_W)); } catch { /* ignore */ }
  };
  const onDetailDragStart = (e: ReactMouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = detailW;
    const maxW = Math.max(360, Math.min(900, window.innerWidth - 360));
    const onMove = (ev: MouseEvent) => {
      const next = Math.max(320, Math.min(maxW, startW + (startX - ev.clientX)));
      setDetailW(next);
    };
    const onUp = (ev: MouseEvent) => {
      const next = Math.max(320, Math.min(maxW, startW + (startX - ev.clientX)));
      setDetailW(next);
      try { localStorage.setItem(DETAIL_W_KEY, String(next)); } catch { /* ignore */ }
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    };
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // 明细接口上限 5000：超出时展示截断提示（summary.span_count 是真实总数）
  const [truncated, setTruncated] = useState(false);
  const [spanTotal, setSpanTotal] = useState(0);
  const [spanLoadingMore, setSpanLoadingMore] = useState(false);
  const [spanDetail, setSpanDetail] = useState<ASpan | null>(null);
  const [highlights, setHighlights] = useState<Record<string, unknown> | null>(null);
  // A8 评论（Langfuse comments 等价）：挂在 trace 上的人工讨论，走 /api/v1/comments
  type TraceComment = { id: string; body: string; author: string; created_ms: number };
  const [comments, setComments] = useState<TraceComment[]>([]);
  const [cmtDraft, setCmtDraft] = useState('');
  const [cmtBusy, setCmtBusy] = useState(false);
  const [spanTableCap, setSpanTableCap] = useState(500);
  const [svcFilter, setSvcFilter] = useState('');
  const [flat, setFlat] = useState(false);
  const [zoom, setZoom] = useState<[number, number] | null>(null);
  const [colorBy, setColorBy] = useState<'service' | 'kind'>('service');
  const [focusId, setFocusId] = useState<string | null>(() => sp.get('focus'));
  const [rootCause, setRootCause] = useState<Set<string>>(new Set());

  const [q, setQ] = useState('');
  const [onlyErr, setOnlyErr] = useState(false);
  const [onlyCritical, setOnlyCritical] = useState(false);

  // 评估/人工评分共用同一个列表：人工评分写进 eval_scores 并标 source=human，
  // 所以提交或删除后重拉一次就能看到新行。
  const reloadEvals = useCallback(() => {
    agentApi.traceEvals(id).then(x => setEvals((x.scores ?? []) as unknown as SpanEval[])).catch(() => {});
  }, [id]);

  // On-demand span detail: selecting a span fetches /spans/{spanId} so the
  // sidebar always has complete attributes/events/resource data.
  useEffect(() => {
    if (!sel?.spanId || !id) { setSpanDetail(null); return; }
    let alive = true;
    apmApi.traceSpan(id, sel.spanId)
      .then(x => { if (alive) setSpanDetail(x as unknown as ASpan); })
      .catch(() => { if (alive) setSpanDetail(null); });
    return () => { alive = false; };
  }, [id, sel?.spanId]);

  const loadMoreSpans = async () => {
    if (!id || spanLoadingMore || !d) return;
    setSpanLoadingMore(true);
    try {
      const offset = d.spans?.length ?? 0;
      const r = await apmApi.traceSpans(id, { limit: 500, offset });
      const more = (r.spans ?? []) as unknown as ASpan[];
      setD(prev => prev ? ({ ...prev, spans: [...(prev.spans ?? []), ...more] }) : prev);
      setSpanTotal(Number(r.total ?? spanTotal));
      setTruncated(!!r.truncated || (d.summary?.span_count ?? 0) > offset + more.length);
    } catch (e) { toast('加载更多 span 失败：' + errText(e)); }
    finally { setSpanLoadingMore(false); }
  };

  const deleteEval = async (e: SpanEval) => {
    if (e.id == null) return;
    try {
      await agentApi.deleteScore(e.id);
      toast('已删除人工评分');
      reloadEvals();
    } catch (err) {
      toast(apiMissing(err) ? '评分接口暂未就绪（501）' : '删除失败：' + errText(err));
    }
  };


  useEffect(() => {
    let alive = true;
    setLoading(true); setErr(null); setSpanDetail(null); setHighlights(null);
    Promise.all([
      apmApi.traceSummary(id),
      apmApi.traceSpans(id, { limit: 500 }),
      apmApi.traceHighlights(id).catch(() => null),
    ]).then(([summaryResp, spansResp, hl]) => {
      if (!alive) return;
      const x = {
        summary: (summaryResp.summary ?? {}),
        spans: (spansResp.spans ?? []),
        bottleneck: String(summaryResp.bottleneck ?? ''),
        critical_path_ms: Number(summaryResp.critical_path_ms ?? 0),
        self_time_ms: (summaryResp.self_time_ms ?? {}),
      } as unknown as ATraceDetail;
      setD(x);
      setSpanTotal(Number(spansResp.total ?? x.spans.length));
      const sc = x.summary?.span_count ?? 0;
      setTruncated(!!spansResp.truncated || sc > (x.spans?.length ?? 0));
      if (hl) setHighlights(hl);
      // 根因高亮必须用本次响应里的 bottleneck：之前放在 effect 尾部读的是闭包里的旧 state，
      // 首次打开详情时恒为空，根因横幅和瀑布高亮都不会出现（D-15）。
      setRootCause(x.bottleneck ? new Set([x.bottleneck]) : new Set());
      setCollapsed(new Set());
      // 超大链路默认折叠到第 2 层（Langfuse 的惰性思路）：root+一级子节点可见，
      // 深层节点展开时再渲染 —— 配合瀑布虚拟滚动，万级 span 也不会卡首帧。
      const sp = x.spans ?? [];
      if (sp.length > 400) {
        const byId = new Map(sp.map((s: ASpan) => [s.span_id, s]));
        const depth = new Map<string, number>();
        for (const s of sp) {
          let d0 = 0, p = s.parent_span_id ? byId.get(s.parent_span_id) : undefined;
          const seen = new Set<string>([s.span_id]);
          while (p && !seen.has(p.span_id)) { d0++; seen.add(p.span_id); p = p.parent_span_id ? byId.get(p.parent_span_id) : undefined; }
          depth.set(s.span_id, d0);
        }
        // 自适应折叠（对齐 Jaeger 的“展开过多不可用”处理）：选最小的深度 D，
        // 使深度 ≤ D 的节点 ≤200 个；折叠所有 depth ≥ D 的节点（折叠节点本身仍可见，子树收起）。
        // 宽而浅的树（叶子占绝大多数）折叠不出更少的可见行 —— 那由瀑布的虚拟滚动兜底。
        const byDepth: number[] = [];
        depth.forEach(d0 => { byDepth[d0] = (byDepth[d0] || 0) + 1; });
        let D = 1, acc = 0;
        for (let d0 = 1; d0 < byDepth.length; d0++) {
          acc += byDepth[d0] || 0;
          if (acc > 200) break;
          D = d0;
        }
        setCollapsed(new Set(sp.filter((s: ASpan) => (depth.get(s.span_id) ?? 0) >= D).map((s: ASpan) => s.span_id)));
      }
    }).catch(e => alive && setErr(String(e.message ?? e)))
      .finally(() => alive && setLoading(false));
    reloadEvals();
  }, [id, reloadEvals]);

  const spans: Span[] = useMemo(() => (d?.spans ?? []).map(s => ({
    spanId: s.span_id, parentSpanId: s.parent_span_id,
    name: s.tool_name ? `${s.name} · ${s.tool_name}` : s.name,
    service: s.service,
    kind: displayKind(s),
    start: s.start_ms, duration: s.duration_ms, status: (s.status === 'error' ? 'error' : 'ok') as Span['status'], statusRaw: s.status, source: 'obs' as Span['source'],
    attrs: { model: s.model ?? '', tool: s.tool_name ?? '', tokens: `${s.input_tokens ?? 0}/${s.output_tokens ?? 0}`, cost: s.cost_usd ?? 0, ...(s.error_msg ? { error: s.error_msg } : {}) },
  })).map(sp => ({
    ...sp,
    self_ms: (d as unknown as { self_time_ms?: Record<string, number> })?.self_time_ms?.[sp.spanId],
    crossService: (() => {
      const parent = (d?.spans ?? []).find(x => x.span_id === sp.parentSpanId);
      return !!parent && parent.service !== sp.service;
    })(),
  })), [d]);

  // 拓扑图（J3）直接吃链路详情里已有的 spans（不再发请求）。kind 走同一套 displayKind 归一，
  // 图上的节点颜色才能和瀑布图例的 KIND_COLOR 对上；自身耗时优先用后端并行归并的结果。
  const graphSpans: GraphSpan[] = useMemo(() => (d?.spans ?? []).map(s => ({
    span_id: s.span_id, parent_span_id: s.parent_span_id, name: s.name, service: s.service,
    kind: displayKind(s), start_ms: s.start_ms, duration_ms: s.duration_ms, status: s.status,
    error_msg: s.error_msg, attributes: s.attributes, self_ms: d?.self_time_ms?.[s.span_id],
  })), [d]);

  // 自身耗时优先用后端并行归并后的值（前端求和会在子 span 重叠时重复计）
  const selfTimeOf = (x: Span) => {
    const fromBackend = (d as unknown as { self_time_ms?: Record<string, number> })?.self_time_ms?.[x.spanId];
    if (typeof fromBackend === 'number') return fromBackend;
    return Math.max(0, x.duration - spans.filter(c => c.parentSpanId === x.spanId).reduce((a, c) => a + c.duration, 0));
  };
  const total = spans.length ? Math.max(...spans.map(s => s.start + s.duration)) - spans[0].start : 0;
  // 搜索只做高亮（保留祖先与层级），「只看错误/关键路径」才是过滤
  // 问题 span：错误 / 根因 / 最慢自身耗时，供“上一处/下一处”跳转
  const problemSpans = useMemo(() => spans.filter(x => x.status === 'error' || rootCause.has(x.spanId)), [spans, rootCause]);
  const problemIdx = Math.max(0, problemSpans.findIndex(x => x.spanId === sel?.spanId));
  // 刻度尺与条形必须用同一个基准（全量 span 的起止），否则“只看错误”后条形会错位；
  // 聚焦时改用被聚焦 span 自身的起止（重标定时间轴），否则聚焦后条形会缩成一团。
  const focused0 = focusId ? spans.find(x => x.spanId === focusId) : undefined;
  const t0 = focused0 ? focused0.start : Math.min(...spans.map(x => x.start));
  const t1 = focused0 ? focused0.start + focused0.duration : Math.max(...spans.map(x => x.start + x.duration));
  const services = [...new Set(spans.map(x => x.service))];
  const jump = (i: number) => {
    if (!problemSpans.length) return;
    const n = ((i % problemSpans.length) + problemSpans.length) % problemSpans.length;
    const sp0 = problemSpans[n];
    setSel(sp0);
    const next = new URLSearchParams(sp); next.set('span', sp0.spanId); setSp(next, { replace: true });
    document.querySelector(`[data-span-id="${sp0.spanId}"]`)?.scrollIntoView({ block: 'center' });
  };

  const shown = spans.filter(s => {
    if (onlyErr && s.status !== 'error') return false;
    const critical = (d as unknown as { critical_path_ms?: number })?.critical_path_ms;
    if (onlyCritical) return critical ? selfTimeOf(s) >= critical * 0.3 : selfTimeOf(s) >= total * 0.35;
    return true;
  });
  // 按服务聚合「自身耗时」（=(span 时长) − (子 span 覆盖区间)）。以前直接累加 duration，
  // 父子叠加后 2.1s 的链路能显示“自身耗时合计 4.06s”，自相矛盾。
  const byService = useMemo(() => {
    const m = new Map<string, number>();
    spans.forEach(x => m.set(x.service, (m.get(x.service) ?? 0) + selfTimeOf(x)));
    const total = [...m.values()].reduce((a, b) => a + b, 0) || 1;
    return [...m.entries()].map(([service, dur]) => ({ service, dur, pct: (dur / total) * 100 })).sort((a, b) => b.dur - a.dur);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spans]);
  // 同一个 Trace 页面组件在切换 trace id 时不会卸载：picked 必须按 trace 记录，
  // 否则从旧链路跳到新链路会继续显示上一条链路的选中 span（数据已换、详情还是旧的）。
  const picked = useRef('');
  useEffect(() => {
    if (!id || spans.length === 0 || picked.current === id) return;
    picked.current = id;
    const want = sp.get('span') ?? sp.get('spanId');
    // 默认选中：明确指定的 ?span= → 第一个错误 span → 根 span → 第一条。
    // 以前没有 error 时是 null，导致打开链路后详情区和 IO 预览整块消失，右侧图例空着。
    const root = spans.find(x => !x.parentSpanId || !spans.some(p => p.spanId === x.parentSpanId));
    const rawSpans = d?.spans ?? [];
    const hasPreview = (id: string) => {
      const r = rawSpans.find(x => x.span_id === id);
      return !!(r && (r.input_preview || r.output_preview
        || r.attributes?.['gen_ai.input.messages'] || r.attributes?.['gen_ai.output.messages']
        || r.attributes?.['gen_ai.prompt'] || r.attributes?.['gen_ai.completion']));
    };
    let fallback = spans.find(x => x.status === 'error') ?? root ?? spans[0] ?? null;
    // LLM 链路：如果根 span 没带输入/输出（如只把 prompt 挂在 LLM 子 span 的 demo/SDK 数据），
    // 自动选第一条有 IO 的 LLM span，避免首屏 IO 预览是空的；根 span 有 IO 时仍优先根。
    if (isLlmView && fallback === root && root && !hasPreview(root.spanId)) {
      const withIo = spans.find(x => x.kind === 'llm' && hasPreview(x.spanId))
        ?? spans.find(x => hasPreview(x.spanId));
      if (withIo) fallback = withIo;
    }
    const target = (want ? spans.find(x => x.spanId === want) : undefined) ?? fallback;
    setSel(target);
    if (target && want !== target.spanId) {
      const next = new URLSearchParams(sp); next.set('span', target.spanId); setSp(next, { replace: true });
    }
  }, [id, spans]); // eslint-disable-line react-hooks/exhaustive-deps

  // 键盘快捷键（对标 Jaeger keyboard-mappings 的精简集）：w/s 上一/下一 span、f/b、
  // [ / ] 展开·折叠全部、o / p 展开·折叠一层、Esc 清除搜索/选择、? 打开帮助
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) {
        if (e.key === 'Escape') { setQ(''); (t as HTMLInputElement).blur(); }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const shownList = shown;
      const idx = sel ? shownList.findIndex(x => x.spanId === sel.spanId) : -1;
      const pick = (i: number) => {
        if (!shownList.length) return;
        const n = (i + shownList.length) % shownList.length;
        setSel(shownList[n]);
      };
      switch (e.key) {
        case 's': case 'j': pick(idx + 1); e.preventDefault(); break;
        case 'w': case 'k': pick(idx - 1); e.preventDefault(); break;
        case 'f': pick(idx + 1); e.preventDefault(); break;
        case 'b': pick(idx - 1); e.preventDefault(); break;
        case ']': setCollapsed(new Set(spans.filter(x => spans.some(c => c.parentSpanId === x.spanId)).map(x => x.spanId))); e.preventDefault(); break;
        case '[': setCollapsed(new Set()); e.preventDefault(); break;
        case 'o': setCollapsed(prev => { const n = new Set(prev); for (const x of spans) n.delete(x.spanId); return n; }); e.preventDefault(); break;
        case 'p': setCollapsed(new Set(spans.filter(x => spans.some(c => c.parentSpanId === x.spanId)).map(x => x.spanId))); e.preventDefault(); break;
        case 'Escape': setQ(''); setSel(null); e.preventDefault(); break;
        case '/': (document.getElementById('span-search') as HTMLInputElement | null)?.focus(); e.preventDefault(); break;
        default: break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [spans, shown, sel]); // eslint-disable-line react-hooks/exhaustive-deps

  // 属性/事件/关联 span 三块读的是明细接口的原始 span（ASpan），不是上面给瀑布用的视图模型：
  // events / raw attributes 只在 ASpan 上有，视图模型里只有拼装过的 attrs。
  const selRaw = useMemo(() => (spanDetail && spanDetail.span_id === sel?.spanId ? spanDetail : (d?.spans ?? []).find(x => x.span_id === sel?.spanId)), [d, sel, spanDetail]);
  const spanTabCounts: Partial<Record<SpanTabKey, number>> = {
    // 事件条数只在 >0 时出现（SigNoz 的做法）：绝大多数 span 没有事件，挂个 0 只是噪音。
    events: selRaw ? spanEventsOf(selRaw).length || undefined : undefined,
    sc: sel ? (sel.parentSpanId ? evals.filter(e => e.span_id === sel.spanId) : evals).length : 0,
  };

  /** 关联 span 里点一条只切选中（改 ?span=）：不动 tab/聚焦/时间窗，也不跳页。 */
  const pickSpan = (spanId: string) => {
    const target = spans.find(x => x.spanId === spanId);
    if (!target) return;
    setSel(target);
    const next = new URLSearchParams(sp); next.set('span', spanId); setSp(next, { replace: true });
  };

  /** 属性值点击的既有语义：默认复制；Alt+点击把它变成一次链路查询（属性用 @ 前缀，与 Datadog 一致）。 */
  const attrValueClick = (k: string, value: unknown, ev: { altKey: boolean }) => {
    if (!k) return;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (ev.altKey) {
      const rawExpr = `${k.includes('.') ? '@' + k : k}:${/^[\w.\-]+$/.test(text) ? text : `"${text}"`}`;
      const expr = isLlmView ? ensureLlmTraceFilter(rawExpr) : rawExpr;
      nav(traceListPath(profile) + '?filter=' + encodeURIComponent(expr) + '&win=6h');
      toast('已按该属性查询');
      return;
    }
    void copyText(text).then(ok => toast(ok ? `已复制 ${k}` : `复制失败：请手动选中 ${k}`));
  };

  const sm = d?.summary;
  // C5：把一个 LLM span 的输入原样带进 Playground（prompt 放正文、模型做默认值、
  // fromTrace 用来在 Playground 顶部标出来源）。一句话都不编：没有输入就禁用按钮并说明原因。
  const seed = useMemo(() => playgroundSeed(d?.spans ?? []), [d]);
  const toPlayground = () => {
    if (!seed.prompt) return;
    const qs = new URLSearchParams();
    qs.set('prompt', seed.prompt);
    const model = seed.model || (sm?.models ?? [])[0] || '';
    if (model) qs.set('model', model);
    qs.set('fromTrace', sm?.trace_id || id);
    nav('/llm/playground?' + qs.toString());
  };

  return (
    <PageWrap>
      {sm && <TitleRow
        crumb={<span className="mono" style={{ fontSize: 12 }}>{sm.service} › {sm.name}</span>}
        title={<span className="row" style={{ gap: 8 }}>
          <Pill state={sm.error_count ? 'bad' : 'ok'}>{sm.error_count ? 'error' : 'ok'}</Pill>
          <span style={{ fontSize: 15, fontVariantNumeric: 'tabular-nums' }}>{ms(sm.duration_ms)}</span>
        </span>}
        actions={<><AskAI label="问这条链路" prompt={`这条链路（${sm.service} ${sm.name}，${Math.round(sm.duration_ms)}ms，${sm.error_count} 个错误）卡在哪一步？根因是什么？`}
            facts={{ chips: [`${nf(sm.duration_ms)}ms`, `${sm.span_count} span`, `${sm.error_count} 错误`] }} />
          <button className="btn" data-testid="trace-to-playground" disabled={!seed.prompt}
            title={seed.prompt
              ? '把这条链路里 LLM span 的输入填进 Playground（同一个模型），改完再真跑一次'
              : '这条链路没有 LLM 输入内容，无法预填 prompt（可在 Playground 手写）'}
            onClick={toPlayground}>在 Playground 试跑</button>
          {/* 标注队列的唯一入口：链路详情头部。批量勾选尚未接（后端 /annotations/batch 已就绪）。 */}
          <button className="btn" data-testid="trace-enqueue"
            title="把这条链路放进标注队列，之后在「标注队列」页做人工复核"
            onClick={async () => {
              try {
                const r = await agentApi.enqueueAnnotationsBatch({ trace_ids: [sm.trace_id], queue: 'default', reason: '人工挑选' });
                toast(enqueueFeedback(r) + '，可在 AI 可观测 → 标注队列复核');
              } catch (e) { toast('加入失败：' + errText(e)); }
            }}>加入标注队列</button>
          <span title={sm.service ? `打开服务页：${sm.service}` : '这条链路没有服务名（service 为空），无法打开服务页'}>
            <button className="btn" disabled={!sm.service} onClick={() => nav(serviceDetailPath(profile, sm.service))}>服务页</button>
          </span><button className="btn btn-primary" onClick={() => { void copyText(location.href).then(ok => toast(ok ? '已复制链路链接' : '复制失败：请手动选中地址栏链接')); }}>复制链接</button></>}
      />}
      {sm && <div className="pad" style={{ padding: '6px 16px', borderBottom: '1px solid var(--line)' }}>
        {/* P4 实体芯片：一条链路本来就要穿过「服务 → 智能体 → 会话」，这些标识做成芯片后
            点哪一处都保留 URL 上的 namespace/时间窗（芯片自己带过去），也取代了原来那行
            「同会话 + 会话详情 →」的裸链接。
            service 恒显示（链路没报服务名时就是灰色「—」）；session 只在链路确实带会话时出现。 */}
        <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 6 }} data-testid="trace-entities">
          <EntityChip kind="service" id={sm.service} llm={isLlmView} />
          {sm.session_id ? <EntityChip kind="session" id={sm.session_id} /> : null}
        </div>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          {rootCause.size > 0 && <Pill state="bad">根因 span 已高亮</Pill>}
          {sm && <>
            <TagChip k="智能体" v={sm.agent || '—'} />
            {/* service 已由上方芯片接管（同一信息 + 点击跳服务页），这里不再重复一个静态标签 */}
            <TagChip k="Span" v={String(sm.span_count)} />
            {/* LLM 链路最关心的三个数：模型、Token、成本，直接放头部，不用先点 span */}
            {(sm.models ?? []).length > 0 && <TagChip k="模型" v={(sm.models ?? []).join(', ')} />}
            {((sm.input_tokens ?? 0) + (sm.output_tokens ?? 0)) > 0 && (
              <TagChip k="Token" v={`${nf(sm.input_tokens ?? 0)} 入 / ${nf(sm.output_tokens ?? 0)} 出`} />
            )}
            {(sm.cost_usd ?? 0) > 0 && <TagChip k="成本" v={usd(sm.cost_usd ?? 0)} />}
            <TagChip k="开始" v={tsFull(sm.start_ms)} />
          </>}
        </div>
      </div>}

      {err && <div className="pad"><Card title="找不到这条链路">
        <Empty main={nf404(err) ? '链路不存在或已过保留期' : '加载失败'} why={nf404(err) ? '链接里的链路 ID 在当前环境/保留窗口内查不到；数据可能被 prune 或来自另一个环境' : err}
          action={isLlmView
            ? <button className="btn" onClick={() => nav('/llm/traces')}>回 LLM 链路</button>
            : <><button className="btn" onClick={() => nav('/apm/traces')}>回链路列表</button>
              <button className="btn btn-ghost" onClick={() => nav('/llm/traces')}>回 LLM 链路</button></>} />
      </Card></div>}
      {loading && <div className="pad"><SkeletonRows n={8} /></div>}

      {!loading && !err && (
        <>
          <div className="Toolbar toolbar" style={{ gap: 8 }}>
        <button className="btn btn-ghost" onClick={() => document.getElementById('span-search')?.focus()} title="聚焦搜索（/）">/</button>
        <input id="span-search" className="btn" style={{ width: 240, textAlign: 'left' }} placeholder="搜索 span（按 / 聚焦）" value={q} onChange={e => setQ(e.target.value)} />
        <button className={'btn' + (onlyErr ? ' btn-primary' : '')} onClick={() => setOnlyErr(v => !v)}>只看错误</button>
        <button className={'btn' + (onlyCritical ? ' btn-primary' : '')} onClick={() => setOnlyCritical(v => !v)} title="只看自身耗时 ≥ 关键路径 30% 的 span（没有关键路径数据时按总耗时 35%）">只看关键路径</button>
        <button className="btn" onClick={() => setCollapsed(new Set(spans.filter(x => spans.some(c => c.parentSpanId === x.spanId)).map(x => x.spanId)))}>折叠全部</button>
        <button className="btn" onClick={() => setCollapsed(new Set())}>展开全部</button>
        <button className={'btn' + (flat ? ' btn-primary' : '')} onClick={() => setFlat(v => !v)} title="按时间平铺，忽略层级">时间线</button>
        {zoom && <button className="btn" onClick={() => setZoom(null)}>取消缩放</button>}
        <span className="dim" style={{ fontSize: 12 }}>{shown.length} / {spans.length} span</span>
        {truncated && <span className="dim" style={{ fontSize: 12, color: 'var(--warn)' }}>链路 span 按需分页加载：当前展示 {spans.length} / {spanTotal} 个；可用 Span 列表的「加载更多 span」继续加载。</span>}
      </div>
      {rootCause.size > 0 && (() => {
        const rc = spans.find(x => rootCause.has(x.spanId));
        if (!rc) return null;
        return (
          <div className="viewsbar" style={{ background: '#fdecee', borderBottom: '1px solid #f5c2c7' }}>
            <span style={{ fontSize: 12, color: 'var(--bad)', fontWeight: 600 }}>疑似根因</span>
            <span className="mono" style={{ fontSize: 12 }}>{rc.name}</span>
            <span className="dim" style={{ fontSize: 11 }}>{rc.service} · {ms(rc.duration)}</span>
            <span className="spacer" />
            <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => setSel(rc)}>定位 span</button>
            <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => nav(`${traceListPath(profile)}?filter=${encodeURIComponent(isLlmView ? ensureLlmTraceFilter('service:' + rc.service + ' status:error') : 'service:' + rc.service + ' status:error')}`)}>看该服务的错误</button>
          </div>
        );
      })()}
      <div className="wf-tools">
        <span className="dim" style={{ fontSize: 11.5 }}
          title="w/s 切换 Span · [ ] 展开/折叠 · / 搜索 · Esc 清除 · Ctrl+滚轮缩放">拖拽缩放 · 双击重置</span>
        <span className="dim" style={{ fontSize: 11.5, marginLeft: 10 }}>着色</span>
        <div className="seg">
          {([['service', '按服务'], ['kind', '按类型']] as const).map(([k, l]) => (
            <button key={k} className={colorBy === k ? 'on' : ''} onClick={() => setColorBy(k)}>{l}</button>
          ))}
        </div>
        {focusId && (
          <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => { setFocusId(null); const n = new URLSearchParams(sp); n.delete('focus'); setSp(n, { replace: true }); }}>重置聚焦</button>
        )}
        <span className="spacer" />
        <button className="btn btn-ghost" style={{ height: 24 }} disabled={!zoom} onClick={() => { if (!zoom) return; const [a, b] = zoom; const m = (a + b) / 2, h = (b - a) / 4; setZoom([m - h, m + h]); }}>放大</button>
        <button className="btn btn-ghost" style={{ height: 24 }} disabled={!zoom} onClick={() => { if (!zoom) return; const [a, b] = zoom; const m = (a + b) / 2, h = (b - a); setZoom([Math.max(t0, m - h), Math.min(t1, m + h)]); }}>缩小</button>
        <button className="btn btn-ghost" style={{ height: 24 }} disabled={!zoom} onClick={() => setZoom(null)}>适应窗口</button>
        {problemSpans.length > 0 && <>
          <span className="dim" style={{ fontSize: 11.5, marginLeft: 8 }}>问题 span {problemIdx + 1}/{problemSpans.length}</span>
          <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => jump(problemIdx - 1)}>↑ 上一处</button>
          <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => jump(problemIdx + 1)}>↓ 下一处</button>
        </>}
      </div>
      <TabRow tabs={[['waterfall', '瀑布'], ['span', 'Span 列表', spans.length], ['stats', '统计'], ['flame', '火焰图'], ['graph', '拓扑图'], ['thread', '线程', threadTotal || undefined], ['evals', '评估', evals.length], ['comments', '评论', comments.length]]} value={view} onChange={setView} />
          {view === 'waterfall' && (
            <div className="trace-split trace-dual" style={{ '--trace-detail-w': `${detailW}px` } as CSSProperties}>
              <div className="trace-main">
                <div className="wf-wrap-head">
                  <span className="wf-head-name">span</span>
                  <div className="wf-head-ruler"><Ruler total={total} /></div>
                  <span className="wf-head-dur">{ms(total)}</span>
                </div>
                <Waterfall spans={shown} bare
                  colorBy={colorBy} focusId={focusId} t0={t0} t1={t1}
                  onFocus={id => { setFocusId(id); const n = new URLSearchParams(sp); if (id) n.set('focus', id); else n.delete('focus'); setSp(n, { replace: true }); }}
                  collapsed={collapsed} onToggle={(id) => setCollapsed(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; })}
                  onSelect={x => { setSel(x); const next = new URLSearchParams(sp); next.set('span', x.spanId); setSp(next, { replace: true }); }}
                  zoom={zoom} onZoom={setZoom} flat={flat} rootCause={rootCause} selectedId={sel?.spanId} search={q} />
                <details className="trace-legend">
                  <summary>图例 · 服务耗时占比</summary>
                  <div className="legend-grid">
                {(() => {
                  // 图例维度与 Color by 一致：kind 时列 kind（用 KIND_COLOR），否则列服务
                  if (colorBy === 'kind') {
                    const kinds = [...new Set(spans.map(x => x.kind))];
                    const counts = kinds.map(k => ({ k, n: spans.filter(x => x.kind === k).length }));
                    const tot = Math.max(1, counts.reduce((a, b) => a + b.n, 0));
                    return counts.map(({ k, n }) => (
                      <div className="legend-row" key={k}>
                        <span className="legend-dot" style={{ background: KIND_COLOR[k] ?? '#8a949e' }} />
                        <span className="legend-name">{k}</span>
                        <span className="legend-pct">{(n / tot * 100).toFixed(1)}%</span>
                        <span className="legend-bar"><i style={{ width: (n / tot * 100) + '%', background: KIND_COLOR[k] ?? '#8a949e' }} /></span>
                      </div>
                    ));
                  }
                  return byService.map(x => (
                    <div className="legend-row" key={x.service}>
                      <span className="legend-dot" style={{ background: serviceColor(x.service, services) }} />
                      <span className="legend-name">{x.service}</span>
                      <span className="legend-pct">{x.pct.toFixed(1)}%</span>
                      <span className="legend-bar"><i style={{ width: x.pct + '%', background: serviceColor(x.service, services) }} /></span>
                    </div>
                  ));
                })()}
                  </div>
                <div className="legend-foot">
                  自身耗时合计 {ms([...byService].reduce((a, b) => a + b.dur, 0))}<br />
                  点击左侧 span 查看详情
                </div>
                </details>
              </div>
              <button type="button" className="trace-vsplit" role="separator" aria-orientation="vertical" aria-label="调整详情面板宽度"
                title="拖动调整详情宽度，双击恢复默认" onMouseDown={onDetailDragStart} onDoubleClick={resetDetailWidth} />
              <aside className="trace-detail-pane" aria-label="span 详情">
                {sel && (
                  <div className="pad" style={{ borderTop: '1px solid var(--line)' }}>
                    <Card title={`Span · ${sel.name}`} sub={`${sel.kind} · ${ms(sel.duration)}`} right={<button className="lnk" onClick={() => setSel(null)}>收起</button>}>
                      <SpanTabRow value={spanTab} counts={spanTabCounts} onChange={setSpanTab} />
                      {spanTab === 'overview' && (
                        <dl className="kv">
                          <dt>span_id</dt><dd className="mono">{sel.spanId}</dd>
                          <dt>父 span</dt><dd className="mono">{sel.parentSpanId || '—'}</dd>
                          <dt>服务 / kind</dt>
                          <dd className="row" style={{ gap: 6 }}>
                            {/* span 的 service 就是处理这段调用的后端服务：跨服务链路里它与父 span 的
                                service 不同（瀑布里也据此标了跨服务），点芯片直接跳到那个服务页。 */}
                            <EntityChip kind="service" id={sel.service} />
                            <span className="mono">{sel.kind}</span>
                          </dd>
                          <dt>开始</dt><dd className="mono">{ts(sel.start)}</dd>
                          <dt>耗时</dt><dd className="mono">{ms(sel.duration)}（自身 {ms(sel.self_ms ?? sel.duration)}，{((sel.self_ms ?? sel.duration) / Math.max(1, sel.duration) * 100).toFixed(0)}%）</dd>
                          <dt>状态</dt><dd>{sel.status === 'error' ? <Pill state="bad">error</Pill> : (sel.statusRaw || sel.status) === 'unset' ? <Pill state="nodata">unset</Pill> : <Pill state="ok">{sel.statusRaw || sel.status || 'ok'}</Pill>}</dd>
                          {(sel as unknown as { model?: string }).model && <div style={{ display: 'contents' }}><dt>模型</dt><dd className="mono">{(sel as unknown as { model?: string }).model}</dd></div>}
                          {(sel.in_tok != null || sel.out_tok != null) && <div style={{ display: 'contents' }}><dt>Token</dt><dd className="mono">{nf(sel.in_tok ?? 0)} 入 / {nf(sel.out_tok ?? 0)} 出</dd></div>}
                          {sel.cost_usd != null && <div style={{ display: 'contents' }}><dt>成本</dt><dd className="mono">${Number(sel.cost_usd).toFixed(6)}</dd></div>}
                          {rootCause.has(sel.spanId) && <div style={{ display: 'contents' }}><dt>根因</dt><dd><Pill state="bad">这段是根因</Pill></dd></div>}
                        </dl>
                      )}
                      {spanTab === 'io' && (() => {
                        const raw = (d?.spans ?? []).find(x => x.span_id === sel.spanId) as unknown as { input_preview?: string; output_preview?: string; error_msg?: string; attributes?: Record<string, unknown> } | undefined;
                        const corrIn = corrections.find(c => c.span_id === sel.spanId && c.field === 'input');
                        const corrOut = corrections.find(c => c.span_id === sel.spanId && c.field === 'output');
                        const openCorr = (field: 'input' | 'output') => {
                          const cur = field === 'input' ? corrIn : corrOut;
                          setCorrEdit({ spanId: sel.spanId, field, original: (field === 'input' ? raw?.input_preview : raw?.output_preview) ?? '', corrected: cur?.corrected ?? '', note: cur?.note ?? '' });
                        };
                        return (
                          <>
                            {corrIn && (
                              <div className="banner-warn" data-testid="corr-banner-input" style={{ fontSize: 11.5, marginBottom: 6 }}>
                                输入已人工纠错{corrIn.note ? `：${corrIn.note}` : ''} · 原始内容仍保留在属性里
                              </div>
                            )}
                            <IOPreview input={corrIn?.corrected ?? raw?.input_preview} output={corrOut?.corrected ?? raw?.output_preview} raw={raw?.attributes}
                              inputCorrected={!!corrIn} outputCorrected={!!corrOut} />
                            {corrOut && (
                              <div className="banner-warn" data-testid="corr-banner-output" style={{ fontSize: 11.5, marginTop: 6 }}>
                                输出已人工纠错{corrOut.note ? `：${corrOut.note}` : ''} · 仅影响本页展示与复制，原始内容与评分记录不变
                              </div>
                            )}
                            <div className="row" style={{ gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                              <button className="btn btn-ghost" style={{ height: 24, fontSize: 11.5 }} data-testid="corr-edit-input" onClick={() => openCorr('input')}>
                                {corrIn ? '编辑输入纠错' : '纠错输入'}
                              </button>
                              <button className="btn btn-ghost" style={{ height: 24, fontSize: 11.5 }} data-testid="corr-edit-output" onClick={() => openCorr('output')}>
                                {corrOut ? '编辑输出纠错' : '纠错输出'}
                              </button>
                              {(corrIn || corrOut) && <Pill state="warn">人工纠错</Pill>}
                            </div>
                            <dl className="kv" style={{ marginTop: 8 }}>
                              <dt>错误</dt><dd className="mono" style={{ color: raw?.error_msg ? 'var(--bad)' : 'var(--t3)' }}>{raw?.error_msg || '—'}</dd>
                            </dl>
                          </>
                        );
                      })()}
                      {spanTab === 'sc' && (() => {
                        // Langfuse 的 Scores tab：该 span 关联的评估分（含阈值判定与理由）
                        // 根 span 展示链路级全部评分（评估多挂在根/LLM span 上）；
                        // 其它 span 只看自己的
                        const isRoot = !sel.parentSpanId;
                        const list = isRoot ? evals : evals.filter(e => e.span_id === sel.spanId);
                        // 评估只挂在链路根与 LLM span 上（后端评估 worker 的范畴），其余 span 永远为空：
                        // 以前一律显示“没有评分”，看 tool/db span 时会被当成 bug。
                        // 但人工评分（A13）对任何 span 都开放，所以只有表格这块降级成说明，下方表单照旧渲染。
                        const autoOnly = !isRoot && sel.kind !== 'llm';
                        return (
                          <>
                            {autoOnly ? <Empty main="该 span 类型不参与自动评估（仅链路根与 LLM span）"
                              why={`当前 span 是 ${sel.kind} 类；评估器只对链路根 span 与 LLM span 打分。你仍可在下方给这段 span 打人工分。`} />
                              : !list.length ? <Empty main="还没有评分" why="评估只覆盖链路根与 LLM span；可在「评估器」页手动触发，或用下方人工评分" />
                              : (
                              <table className="tbl dense">
                                <thead><tr><th>评估器</th><th>分数</th><th className="num">阈值</th><th>结论</th><th>理由</th><th>来源</th><th style={{ width: 56 }} /></tr></thead>
                                <tbody>{list.map((e, i) => {
                                  const th = e.threshold ?? 0.7;
                                  const pass = e.score >= th;
                                  return (
                                    <tr key={e.id != null ? 'id' + e.id : i}>
                                      <td className="mono">{e.evaluator}</td>
                                      <td className="num tnum">{e.score.toFixed(2)}</td>
                                      <td className="num tnum">{th.toFixed(2)}</td>
                                      <td><Pill state={pass ? 'ok' : 'bad'}>{pass ? '通过' : '未通过'}</Pill></td>
                                      <td className="dim">{e.reasoning || e.label || '—'}</td>
                                      <td className="dim">{e.source === 'human' ? '人工' : e.source === 'judge' ? '模型' : '规则'}</td>
                                      <td>{e.source === 'human' && e.id != null && (
                                        <button className="btn btn-ghost" style={{ height: 22 }} title="删除这条人工评分"
                                          onClick={() => deleteEval(e)}>删除</button>
                                      )}</td>
                                    </tr>
                                  );
                                })}</tbody>
                              </table>
                            )}
                            <ManualScoreForm traceId={id} spanId={sel.spanId} onSaved={reloadEvals} />
                          </>
                        );
                      })()}
                      {spanTab === 'events' && (selRaw
                        ? <SpanEvents span={selRaw} />
                        : <div data-testid="span-events" className="dim" style={{ fontSize: 12 }}>该 Span 的事件未包含在当前明细中。</div>)}
                      {spanTab === 'attributes' && (() => {
                        // span 没上报 attributes 时，沿用核心字段拼出的等价视图（改造前就是这个兜底），
                        // 但要明说来源，避免把拼装视图当成原始属性。
                        const supplied = selRaw?.attributes && Object.keys(selRaw.attributes).length > 0 ? selRaw.attributes : undefined;
                        const attrs = supplied ?? { ...sel.attrs, span_id: sel.spanId, parent: sel.parentSpanId, service: sel.service, kind: sel.kind, duration_ms: sel.duration, status: sel.status };
                        return <SpanAttributes attrs={attrs} synthesized={!supplied} onValueClick={attrValueClick} />;
                      })()}
                      {spanTab === 'links' && (selRaw
                        ? <SpanLinks span={selRaw} spans={d?.spans ?? []} onSelect={pickSpan} />
                        : <div data-testid="span-links" className="dim" style={{ fontSize: 12 }}>该 Span 的关联信息未包含在当前明细中。</div>)}
                      {/* Langfuse 的观察级评论：objectType=observation，targetId=span_id */}
                      {spanTab === 'comments' && <SpanComments spanId={sel.spanId} />}
                    </Card>
                  </div>
                )}
                {!sel && (
                  <div className="pad" data-testid="trace-detail-empty">
                    <Empty main="选择一个 span" why="点击左侧瀑布中的任意 span，查看概览、输入输出、属性、事件、评分和评论" />
                  </div>
                )}
              </aside>
            </div>
          )}
          {view === 'stats' && (
            <div className="pad">
              <TraceStatsView spans={spans} onFocus={op => { setQ(op); setView('waterfall'); }} />
              {highlights && (
                <div style={{ marginTop: 12 }} data-testid="trace-highlights">
                  <Card title="Highlights" sub="按服务/视图的首个 span（GET /api/v1/apm/traces/{id}/highlights）">
                    <pre className="mono" style={{ whiteSpace: 'pre-wrap', maxHeight: 180, overflow: 'auto', fontSize: 11 }}>
                      {JSON.stringify(highlights, null, 2)}
                    </pre>
                  </Card>
                </div>
              )}
            </div>
          )}
          {view === 'flame' && (
            <div className="pad"><FlameView spans={spans} onPick={op => { setQ(op); setView('waterfall'); }} /></div>
          )}
          {view === 'graph' && <TraceGraphView spans={graphSpans} />}
          {view === 'thread' && (
            <div className="pad" data-testid="trace-thread-view">
              <Card title="线程视图" sub={`${threadTotal} 个 AI span · 按时间顺序`}>
                {threadLoading ? <SkeletonRows n={4} /> : threadErr ? (
                  <Empty main="线程加载失败" why={threadErr} action={<button className="btn" onClick={() => setView('thread')}>重试</button>} />
                ) : threadItems.length === 0 ? (
                  <Empty main="没有 AI / 工具 span" why="该链路只有普通服务 span，线程视图只展示 LLM/Tool/Agent/Chain 等 AI span。" />
                ) : (
                  <div className="row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                    {threadItems.map(s => (
                      <button key={s.span_id} type="button" className="row" data-testid={`thread-span-${s.span_id}`}
                        style={{ gap: 10, padding: '8px 10px', border: '1px solid var(--line)', borderRadius: 8, textAlign: 'left' }}
                        onClick={() => { setView('waterfall'); const next = new URLSearchParams(sp); next.set('span', s.span_id); setSp(next, { replace: true }); }}>
                        <Pill state={s.status === 'error' ? 'bad' : 'ok'}>{s.status || 'ok'}</Pill>
                        <span className="mono">{s.kind || 'span'}</span>
                        <strong>{s.name}</strong>
                        <span className="dim">{s.service}</span>
                        <span className="mono" style={{ marginLeft: 'auto' }}>{ms(s.duration_ms)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </Card>
            </div>
          )}
          {view === 'comments' && (
            <div className="pad">
              <Card title="评论" sub={`${comments.length} 条 · 团队讨论留痕（挂在链路上，不写回评分）`}>
                <div className="row" style={{ gap: 8, marginBottom: 10 }}>
                  <input className="input" style={{ flex: 1 }} value={cmtDraft} placeholder="写下你的判断或结论（最多 2000 字）"
                    onChange={e => setCmtDraft(e.target.value)}
                    onKeyDown={async e => {
                      if (e.key !== 'Enter' || cmtBusy) return;
                      const body = cmtDraft.trim();
                      if (!body) return;
                      setCmtBusy(true);
                      try {
                        const r = await fetch('/api/v1/comments', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ entity: 'trace', id, body }) });
                        const j = await r.json();
                        if (!r.ok) throw new Error(j.error || 'failed');
                        setComments(c => [...c, j.comment]); setCmtDraft(''); toast('已发表评论');
                      } catch (err) { toast('发表失败：' + String((err as Error).message ?? err)); }
                      setCmtBusy(false);
                    }} />
                  <button className="btn btn-primary" disabled={cmtBusy || !cmtDraft.trim()} onClick={async () => {
                    const body = cmtDraft.trim();
                    if (!body) return;
                    setCmtBusy(true);
                    try {
                      const r = await fetch('/api/v1/comments', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ entity: 'trace', id, body }) });
                      const j = await r.json();
                      if (!r.ok) throw new Error(j.error || 'failed');
                      setComments(c => [...c, j.comment]); setCmtDraft(''); toast('已发表评论');
                    } catch (err) { toast('发表失败：' + String((err as Error).message ?? err)); }
                    setCmtBusy(false);
                  }}>发表</button>
                </div>
                {comments.length === 0 ? <Empty main="还没有评论" why="排查结论写在链路上，别人打开同一链路就能看到" />
                  : <div className="stack">
                    {comments.slice().sort((a, b) => b.created_ms - a.created_ms).map(c => (
                      <div key={c.id} className="row" style={{ gap: 10, padding: '8px 0', borderBottom: '1px solid var(--line)', alignItems: 'flex-start' }}>
                        <span style={{ width: 70, flex: '0 0 70px', fontSize: 12, color: 'var(--t3)' }}>{c.author || '匿名'}</span>
                        <span style={{ flex: 1, fontSize: 13, whiteSpace: 'pre-wrap', lineHeight: 1.6 }}>{c.body}</span>
                        <span className="dim" style={{ fontSize: 11.5 }}>{tsFull(c.created_ms)}</span>
                        <button className="btn btn-ghost" style={{ height: 22 }} onClick={async () => {
                          try {
                            const r = await fetch(`/api/v1/comments?entity=trace&id=${encodeURIComponent(id)}&comment_id=${encodeURIComponent(c.id)}`, { method: 'DELETE' });
                            if (!r.ok) throw new Error((await r.json()).error || 'failed');
                            setComments(list => list.filter(x => x.id !== c.id)); toast('已删除');
                          } catch (err) { toast('删除失败：' + String((err as Error).message ?? err)); }
                        }}>删除</button>
                      </div>
                    ))}
                  </div>}
              </Card>
            </div>
          )}
          {view === 'evals' && (
            <div className="pad">
              <Card title="评估结果" sub={`${evals.length} 条`}>
                {evals.length === 0 ? <Empty main="还没有评估" why="在「评估器」页点「立即评估」，或稍后等待自动评估" /> : (
                  <Table dense cols={[
                    { key: 'evaluator', label: '评估器' },
                    { key: 'label', label: '结论', render: r => <Pill state={Number(r.score) >= 0.8 ? 'ok' : Number(r.score) >= 0.5 ? 'warn' : 'bad'}>{scoreLabelText(String(r.label))}</Pill> },
                    { key: 'score', label: '得分', right: true, render: r => Number(r.score).toFixed(2) },
                    { key: 'reasoning', label: '理由' },
                  ]} rows={evals as unknown as Record<string, unknown>[]} />
                )}
              </Card>
            </div>
          )}
          {view === 'span' && (
            <div className="pad">
              <Card title="Span 列表" sub={`${spans.length} 个 · 按开始时间`}
                right={<div className="row" style={{ gap: 6 }}>
                  <span className="dim" style={{ fontSize: 11.5 }}>服务</span>
                  <select className="btn" style={{ height: 26 }} value={svcFilter} onChange={e => setSvcFilter(e.target.value)}>
                    <option value="">全部</option>
                    {[...new Set(spans.map(x => x.service))].map(sv => <option key={sv} value={sv}>{sv}</option>)}
                  </select>
                  <button className="btn btn-ghost" onClick={() => {
                    exportCsv(`spans-${id}.csv`,
                      ['span_id', 'parent', 'service', 'kind', 'name', 'start', 'duration_ms', 'status'],
                      spans.map(r => [r.spanId, r.parentSpanId, r.service, r.kind, r.name, tsFull(r.start), r.duration, r.status]));
                    toast(`已导出 ${spans.length} 个 span`);
                  }}>导出 CSV</button>
                </div>}>
                {spans.length === 0 ? <Empty main="没有 span" why="该链路可能已被清理" /> : (<>
                  <Table
                    initialSort={{ key: 'start', dir: 'asc' }}
                    cols={[
                      { key: 'name', label: 'span' },
                      { key: 'kind', label: '类型', render: r => <Pill state="plain">{(r as Span).kind}</Pill> },
                      { key: 'service', label: '服务' },
                      { key: 'duration', label: '耗时', right: true, sortable: true, render: r => {
                        const maxD = Math.max(...spans.map(x => x.duration), 1);
                        return <span className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                          <span style={{ width: 60, height: 8, background: 'var(--surface-3)', borderRadius: 2, overflow: 'hidden' }}>
                            <span style={{ display: 'block', height: '100%', width: `${(r.duration / maxD) * 100}%`, background: 'var(--primary)' }} />
                          </span>
                          <span className="tnum">{ms(r.duration)}</span>
                        </span>;
                      } },
                      { key: 'self', label: '自身耗时', right: true, render: r => ms(selfTimeOf(r as Span)) },
                      { key: 'status', label: '状态', render: r => <Pill state={(r as Span).status === 'ok' ? 'ok' : 'bad'}>{(r as Span).status}</Pill> },
                      { key: 'start', label: '开始', sortable: true, render: r => ts((r as Span).start) },
                    ]}
                    rows={(spanTableCap < shown.length ? shown.slice(0, spanTableCap) : shown).filter(r => !svcFilter || r.service === svcFilter)}
                    onRow={r => { setSel(r); setView('waterfall'); }}
                  />
                  {/* 大表渲染上限（Langfuse 的惰性思路）：5000 行 ≈ 5 万 DOM，首渲染会卡；分步加载 */}
                  {spanTableCap < spans.length && (
                    <div className="pager">
                      <span className="dim">已显示前 {spanTableCap} / {nf(spans.length)} 行（数据已完整，仅分步渲染）</span>
                      <span className="spacer" />
                      <button className="btn" onClick={() => setSpanTableCap(c => c + 1000)}>再多显示 1000 行</button>
                    </div>
                  )}
                  {spans.length < spanTotal && (
                    <div className="pager" data-testid="trace-spans-more">
                      <span className="dim">按需加载：当前 {nf(spans.length)} / 共 {nf(spanTotal)} 个 span（服务端分页 limit=500）</span>
                      <span className="spacer" />
                      <button className="btn" disabled={spanLoadingMore} onClick={() => void loadMoreSpans()} data-testid="trace-spans-load-more">
                        {spanLoadingMore ? '加载中…' : '加载更多 span'}
                      </button>
                    </div>
                  )}
                </>)}
              </Card>
            </div>
          )}
        </>
      )}
      {corrEdit && (() => {
        const existing = corrections.some(c => c.span_id === corrEdit.spanId && c.field === corrEdit.field);
        return (
          <Modal title={`人工纠错 · ${corrEdit.field === 'input' ? '输入' : '输出'} · ${sel?.name ?? corrEdit.spanId}`} onClose={() => setCorrEdit(null)} wide
            footer={<>
              {existing && <button className="btn btn-ghost" data-testid="corr-revert" disabled={corrBusy}
                onClick={async () => {
                  setCorrBusy(true);
                  try { await correctionsApi.remove(id, corrEdit.spanId, corrEdit.field); toast('已撤销纠错，恢复原始预览'); setCorrEdit(null); reloadCorrections(); }
                  catch (e) { toast('撤销失败：' + errText(e)); } finally { setCorrBusy(false); }
                }}>撤销纠错</button>}
              <span className="spacer" />
              <button className="btn" onClick={() => setCorrEdit(null)}>取消</button>
              <button className="btn btn-primary" data-testid="corr-save" disabled={corrBusy}
                onClick={async () => {
                  if (!corrEdit.corrected.trim()) { toast('纠错内容不能为空'); return; }
                  setCorrBusy(true);
                  try {
                    await correctionsApi.save({ trace_id: id, span_id: corrEdit.spanId, field: corrEdit.field, corrected: corrEdit.corrected, note: corrEdit.note.trim() || undefined });
                    toast('已保存人工纠错'); setCorrEdit(null); reloadCorrections();
                  } catch (e) { toast('保存失败：' + errText(e)); } finally { setCorrBusy(false); }
                }}>{corrBusy ? '保存中…' : '保存纠错'}</button>
            </>}>
            <div className="dim" style={{ fontSize: 12, marginBottom: 8 }}>
              原始{corrEdit.field === 'input' ? '输入' : '输出'}保留不动；纠错只影响本页的预览/复制，并记录在控制面供评估与复核引用。
            </div>
            <div className="dim" style={{ fontSize: 11.5, marginBottom: 4 }}>原始内容</div>
            <pre className="mono" style={{ whiteSpace: 'pre-wrap', fontSize: 11.5, margin: '0 0 10px', padding: 8, border: '1px solid var(--line)', borderRadius: 4, maxHeight: 140, overflow: 'auto' }}>{corrEdit.original || '（空）'}</pre>
            <div className="dim" style={{ fontSize: 11.5, marginBottom: 4 }}>纠错后的{corrEdit.field === 'input' ? '输入' : '输出'}</div>
            <textarea className="input mono" data-testid="corr-text" rows={6} value={corrEdit.corrected}
              style={{ width: '100%', lineHeight: 1.5 }} placeholder="填写修正后的内容…"
              onChange={e => setCorrEdit({ ...corrEdit, corrected: e.target.value })} />
            <div className="dim" style={{ fontSize: 11.5, marginTop: 8, marginBottom: 4 }}>纠错说明（可选）</div>
            <input className="input" data-testid="corr-note" value={corrEdit.note} placeholder="为什么修正（例如：原回答泄露手机号已脱敏）"
              onChange={e => setCorrEdit({ ...corrEdit, note: e.target.value })} />
          </Modal>
        );
      })()}
    </PageWrap>
  );
}
