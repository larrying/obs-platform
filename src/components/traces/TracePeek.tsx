// 链路预览抽屉（对齐 Langfuse TablePeekViewTraceDetail）：点行先看预览，再决定进不进详情。
//
// 三条约束：
//   1) 组件不发任何请求：数据由父组件取好传进来（agentApi.trace → GET /api/v1/apm/traces/{id}），
//      这样「列表点一行」不会在抽屉里再发一次请求，也不会出现「抽屉自己换了 id 又去取」的双源。
//   2) 显隐只由 traceId=null 控制：父组件的选中状态、滚动位置、查询条件全都不卸载。
//   3) 评分不在 /traces/{id} 的回包里（ATraceDetail 只有 summary/spans/critical_path_ms/
//      self_time_ms/bottleneck），它在 GET /traces/{id}/evaluations。所以 scores 是单独的
//      可选 prop（父组件用 agentApi.traceEvals 取，和 src/pages/trace.tsx:256 同一条路径）；
//      不传或为空就不渲染评分区，绝不猜一个数字出来。
import { useEffect, useRef, type ReactNode } from 'react';
import { Badge } from '@obs/ui';
import type { ASpan, AScore, ATraceDetail } from '../../data/agentApi';
import { ms, nf, toast, tsFull, usd } from '../../ui';
import { shortTraceId } from './TraceListView';
import { copyText } from '../../lib/clipboard';
import { decodeDisplayText } from '../../lib/displayText';
import { isScorePassed } from '../../lib/scores';

import { traceDetailPath } from '../../lib/surfaceRoutes';
/** 抽屉宽度（px）：与 Langfuse peek 的窄抽屉同档，够放 I/O 预览又不遮住半张表。 */
const PEEK_W = 420;
/** 抽屉头部/底部高度（px）：头部与 ContainerDrawer 一致，底部同高，中间只剩正文滚动。 */
const BAR_H = 44;
/** I/O 预览最多 6 行：12px 字 + 15px 行高 → 6×15=90px，超出在框内滚动（hover 有 title 全文）。 */
const IO_MAX_H = 6 * 15;
/** 「最慢的 span」只列 5 条：peek 的用途是判断「要不要点进去」，不是替代瀑布图。 */
const SLOW_TOP_N = 5;

/**
 * 评分通过率：兼容不同评估器的 label 方言（ok/true/pass 都算通过，empty/false/fail 算不通过）；
 * 无法识别 label 时才退回分值 `score >= 0.5`（评估器是 0/1 两档，0.5 正好是分界）。
 */
function passRate(scores: AScore[]): { total: number; ratio: number } {
  const passed = scores.filter(s => isScorePassed(s)).length;
  return { total: scores.length, ratio: scores.length ? passed / scores.length : 0 };
}

function slowestSpans(spans: ASpan[], n = SLOW_TOP_N): ASpan[] {
  return [...spans].sort((a, b) => b.duration_ms - a.duration_ms).slice(0, n);
}

/** 工具最多列 3 个，其余折成「+N」：peek 只有 420px，列全了会换行挤掉耗时列。 */
function toolsText(tools: string[]): string {
  if (tools.length === 0) return '';
  const shown = tools.slice(0, 3).join('、');
  return tools.length > 3 ? `${shown} +${tools.length - 3}` : shown;
}

/** 输入/输出的一段：等宽、最多 6 行、可滚动、title 给全文；空时给「—」+ 一句为什么是空的。 */
function IOBlock({ label, text, emptyHint }: { label: string; text: string; emptyHint: string }) {
  const shown = text ? decodeDisplayText(text) : '';
  return (
    <div className="min-w-0">
      <div className="mb-1 text-note text-t3">{label}</div>
      {shown ? (
        <div
          className="sg-mono overflow-auto whitespace-pre-wrap break-words rounded-sm border border-line bg-surface-2 px-2 py-1 leading-[15px] text-t2"
          style={{ maxHeight: IO_MAX_H }}
          title={shown}
        >
          {shown}
        </div>
      ) : (
        <div className="rounded-sm border border-line bg-surface-2 px-2 py-1">
          <div className="sg-mono leading-[15px] text-t3">—</div>
          <div className="mt-0.5 text-note text-t3">{emptyHint}</div>
        </div>
      )}
    </div>
  );
}

/** 一格指标（span 数 / token / 成本）：数字用 sg-num 对齐位数。 */
function Metric({ label, value, title }: { label: string; value: ReactNode; title?: string }) {
  return (
    <div className="min-w-0 rounded-sm border border-line bg-surface-2 px-2 py-1" title={title}>
      <div className="text-note text-t3">{label}</div>
      <div className="sg-num truncate text-ctl font-semibold text-t1">{value}</div>
    </div>
  );
}

/** 一行「标签 + 等宽值」：模型/工具这类不定长的列表用它，值截断、title 给全文。 */
function Fact({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="min-w-0">
      <div className="text-note text-t3">{label}</div>
      <div className="sg-mono truncate text-t1" title={title ?? value}>
        {value || '—'}
      </div>
    </div>
  );
}

export function TracePeek({
  traceId,
  onClose,
  onOpenFull,
  onEnqueue,
  data,
  loading,
  error,
  scores,
  llm,
}: {
  /** null = 抽屉关闭（显隐只由它控制，父组件状态不卸载）。 */
  traceId: string | null;
  onClose: () => void;
  /** 进完整详情页；span 行也只传链路 id（父组件按需要带 span 参数跳转）。 */
  onOpenFull: (id: string) => void;
  /** 加入标注队列（父组件负责调 agentApi.enqueueAnnotation 与 toast）。 */
  onEnqueue: (id: string) => void;
  /** GET /api/v1/apm/traces/{id} 的回包；父组件取，组件不发请求。 */
  data: ATraceDetail | null;
  loading: boolean;
  error: string | null;
  /** GET /api/v1/apm/traces/{id}/evaluations 的 scores；不传/为空则不渲染评分区。 */
  scores?: AScore[] | null;
  /** LLM 视图：复制出去的深链使用 /llm/traces/:id，别人打开时导航仍归 AI。 */
  llm?: boolean;
}) {
  // Esc 关闭：只有打开时才挂监听，关着的时候不抢页面上其它 Esc（比如日志抽屉、快捷键浮层）。
  const panelRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!traceId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [traceId, onClose]);

  if (!traceId) return null;

  const sum = data?.summary ?? null;
  const status = sum?.status ?? '';
  const isError = !!status && status !== 'ok';
  const models = sum?.models ?? [];
  const tools = sum?.tools ?? [];
  const slow = slowestSpans(data?.spans ?? []);
  const rate = scores && scores.length ? passRate(scores) : null;

  const copyLink = () => {
    // 深链形状与详情页同一条：<origin><pathname>#/trace/<id>（hash 路由，见 main.tsx）。
    const link = location.origin + location.pathname + '#' + traceDetailPath(llm ? 'llm' : 'apm', traceId);
    void copyText(link).then(ok => toast(ok ? '已复制链路链接' : '复制失败：浏览器拒绝了剪贴板'));
  };

  return (
    // 非模态右侧停靠面板（Langfuse TablePeekView）：不加遮罩，列表和视图切换仍可操作。
    <aside
      ref={panelRef}
      aria-label="链路预览"
      data-testid="trace-peek"
      // 从顶栏下方开始：顶栏是全局导航（时间/命名空间），peek 不该盖住它
      className="fixed bottom-0 right-0 z-50 flex flex-col border-l border-line bg-surface shadow-2xl"
      style={{ width: PEEK_W, maxWidth: 'calc(100vw - 16px)', top: 48 }}
    >
        <header
          className="flex shrink-0 items-center gap-2 border-b border-line px-3"
          style={{ height: BAR_H }}
        >
          <span className="sg-mono shrink-0 text-ctl font-semibold text-t1" title={traceId}>
            …{shortTraceId(traceId)}
          </span>
          {sum ? (
            <Badge variant={isError ? 'bad' : 'ok'}>{isError ? 'error' : 'ok'}</Badge>
          ) : null}
          <span className="sg-num shrink-0 text-note text-t2" title="链路总耗时">
            {sum ? ms(sum.duration_ms) : '—'}
          </span>
          <span
            className="sg-mono sg-num min-w-0 truncate text-note text-t3"
            title={sum ? tsFull(sum.start_ms) : undefined}
          >
            {sum ? tsFull(sum.start_ms) : '—'}
          </span>
          <button
            type="button"
            data-testid="trace-peek-close"
            aria-label="关闭（Esc）"
            title="关闭（Esc）"
            className="ml-auto inline-flex min-h-[24px] min-w-[24px] shrink-0 items-center justify-center rounded-sm px-1 text-note text-t3 hover:bg-surface-2 hover:text-t1"
            onClick={onClose}
          >
            ✕
          </button>
        </header>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3">
          {error ? (
            <div className="text-note text-bad" role="alert">
              打开预览失败：{error}
            </div>
          ) : null}
          {loading && !data ? <div className="text-note text-t3">加载中…</div> : null}

          {sum ? (
            <>
              <IOBlock
                label="输入"
                text={sum.preview_in ?? ''}
                emptyHint="这条链路没有 LLM 输入"
              />
              <IOBlock
                label="输出"
                text={sum.preview_out ?? ''}
                emptyHint="这条链路没有 LLM 输出"
              />

              <div className="grid grid-cols-3 gap-2">
                <Metric label="Span" value={nf(sum.span_count)} />
                <Metric
                  label="Token 入/出"
                  value={`${nf(sum.input_tokens)} / ${nf(sum.output_tokens)}`}
                  title={`输入 ${sum.input_tokens.toLocaleString('zh-CN')} · 输出 ${sum.output_tokens.toLocaleString('zh-CN')}`}
                />
                <Metric label="成本" value={sum.cost_usd ? usd(sum.cost_usd) : '—'} />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <Fact
                  label="模型"
                  value={models.length ? models.join('、') : '—'}
                  title={models.length ? models.join('、') : undefined}
                />
                <Fact
                  label="工具"
                  value={toolsText(tools)}
                  title={tools.length ? tools.join('、') : undefined}
                />
              </div>

              {rate ? (
                <div className="text-note text-t2" data-testid="trace-peek-scores">
                  评分 <b className="sg-num font-semibold text-t1">{rate.total}</b> 条 · 通过率{' '}
                  <b className="sg-num font-semibold text-t1">
                    {Math.round(rate.ratio * 100)}%
                  </b>
                </div>
              ) : null}

              <div>
                <div className="mb-1 text-note text-t3">最慢的 {SLOW_TOP_N} 个 span</div>
                {slow.length === 0 ? (
                  <div className="text-note text-t3">这条链路没有 span 数据</div>
                ) : (
                  <div className="flex flex-col">
                    {slow.map(s => (
                      <button
                        key={s.span_id}
                        type="button"
                        data-testid="trace-peek-span"
                        className="sg-row flex w-full items-center gap-2 border-b border-line px-1 py-1 text-left"
                        title={`${s.name || s.span_id} · 点击打开完整链路`}
                        onClick={() => onOpenFull(traceId)}
                      >
                        <span className="min-w-0 flex-1 truncate text-note text-t1">
                          {s.name || '—'}
                        </span>
                        <span className="shrink-0 text-note text-t3" title={s.service}>
                          {s.service || '—'}
                        </span>
                        <span className="sg-num shrink-0 text-note text-t2">
                          {ms(s.duration_ms)}
                        </span>
                        <span className="shrink-0 rounded-sm border border-line px-1 text-note text-t3 uppercase">
                          {s.kind || '—'}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : null}
        </div>

        <footer
          className="flex shrink-0 items-center gap-2 border-t border-line px-3"
          style={{ height: BAR_H }}
        >
          <button
            type="button"
            data-testid="trace-peek-open"
            className="sg-btn primary"
            onClick={() => onOpenFull(traceId)}
          >
            打开完整链路
          </button>
          <button
            type="button"
            data-testid="trace-peek-enqueue"
            className="sg-btn"
            onClick={() => onEnqueue(traceId)}
          >
            加入标注队列
          </button>
          <button type="button" className="sg-btn" onClick={copyLink}>
            复制链接
          </button>
        </footer>
    </aside>
  );
}
