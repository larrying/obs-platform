// P4 实体芯片：任何页面出现「实体」都渲染成芯片，点击即跳到该实体的详情页
// （docs/product/interaction-design.md §P4 实体芯片 + §3 跨信号跳转矩阵）。
//
// 三条规则照 P4 原文实现，不在这里"改进"：
//   1) 只显示短 ID：trace 取后 16 位、span 取后 12 位。上游的 trace id 是同一前缀的
//      32 位十六进制，取前 N 位全站看起来一模一样（见 service.tsx 既有写法）。
//      service / host 本身就是人给的名字，直接显示（超长用 CSS 截断）。
//   2) 跳转保留当前 namespace / 时间窗：跨信号跳过去必须还是同一口径，否则从日志
//      跳到链路会莫名其妙换掉命名空间和时间范围，数字对不上。
//   3) 用 <a href>：键盘 Enter 原生可激活，浏览器后退即回原位，不自己造历史栈。
//
// 跳转目标与 main.tsx 的路由表逐条核对过（规格里的 /service/<name>、/session/<id>
// 在路由表里不存在，照抄会落到 `*` 的「页面不存在」）：
//   trace   → /trace/:id
//   span    → /trace/:traceId?span=:id   （trace 页读 ?span= 定位瀑布里的 span）
//   service → /apps/:name                （原规格写 /service/<name>，实际路由是 apps/:name）
//   session → /sessions/:id              （原规格写 /session/<id>，实际路由是 sessions/:id）
//   host    → /hosts?host=:name          （主机详情路由还有 /hosts/:name，本芯片按 P4 规格用 query 形式；
//                                          infra-detail 列表页目前只把这个参数收下，还没按它过滤）
import { useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Check, Copy } from 'lucide-react';
import { toast } from '../ui';
import { copyText } from '../lib/clipboard';
import type { LogRecord } from '../data/logs';

export type EntityKind = 'trace' | 'span' | 'service' | 'session' | 'host';

/** 芯片上那半个字：中文名让「这个短 ID 是什么」不用猜。 */
const KIND_NAME: Record<EntityKind, string> = {
  trace: '链路',
  span: 'Span',
  service: '服务',
  session: '会话',
  host: '主机',
};

/** 只对这些实体截尾：trace/span 是机器 ID，service/host 是名字（截断交给 CSS）。 */
const TAIL: Partial<Record<EntityKind, number>> = { trace: 16, span: 12 };

/** 跨页要带过去的作用域与时间窗参数（本期全站就这几个口径，见 P4 规则二）。 */
const KEEP_PARAMS = ['namespace', 'from', 'to', 'win'] as const;

function targetOf(kind: EntityKind, id: string, traceId: string, llm = false): string {
  const enc = encodeURIComponent;
  switch (kind) {
    case 'trace':
      return llm ? `/llm/traces/${enc(id)}` : `/apm/traces/${enc(id)}`;
    case 'span':
      // 没有所属 trace 就没法定位 span，返回空串让调用方渲染成不可点的芯片。
      return traceId ? (llm ? `/llm/traces/${enc(traceId)}?span=${enc(id)}` : `/apm/traces/${enc(traceId)}?span=${enc(id)}`) : '';
    case 'service':
      return llm ? `/llm/apps/${enc(id)}` : `/apm/services/${enc(id)}`;
    case 'session':
      return `/sessions/${enc(id)}`;
    case 'host':
      return `/hosts?host=${enc(id)}`;
  }
}

function shortOf(kind: EntityKind, id: string): string {
  const tail = TAIL[kind];
  return tail && id.length > tail ? '…' + id.slice(-tail) : id;
}

/** 目标路径 + 当前 URL 上的作用域/时间窗 → 完整 href（目标自带的参数优先，不被覆盖）。 */
function hrefFor(path: string, search: string): string {
  const [base, ownQs] = path.split('?');
  const own = new URLSearchParams(ownQs ?? '');
  const cur = new URLSearchParams(search);
  for (const k of KEEP_PARAMS) {
    const v = cur.get(k);
    if (v && !own.has(k)) own.set(k, v);
  }
  const qs = own.toString();
  return '#' + base + (qs ? '?' + qs : '');
}

export interface EntityChipProps {
  kind: EntityKind;
  /** 完整 ID / 名称；空串 = 没有这个实体（渲染不可点的「—」，避免点出一个 404）。 */
  id: string;
  /** span 芯片必填：定位 span 需要它所属的 trace。 */
  traceId?: string;
  /** 覆盖显示文本（默认按 kind 规则截断）。 */
  label?: string;
  /** LLM 视角：trace/service 跳 AI 路径，而不是 APM 路径。 */
  llm?: boolean;
  className?: string;
}

export function EntityChip({ kind, id, traceId = '', label, className = '', llm = false }: EntityChipProps) {
  const loc = useLocation();
  const [copied, setCopied] = useState(false);
  const name = KIND_NAME[kind];
  const full = id.trim();
  const testId = `entity-chip-${kind}`;

  // 没有 ID：灰色「—」，标题说明为什么跳不了。日志不是从 trace 上下文写入时就走这里。
  if (!full) {
    return (
      <span
        data-testid={testId}
        data-entity-missing="1"
        title={`这条记录没有${name}标识，无法跳转`}
        className={
          'inline-flex items-center gap-1 rounded-ctl border border-line px-1.5 py-0.5 text-note text-t3 ' +
          className
        }
      >
        <span>{name}</span>
        <span className="font-mono">—</span>
      </span>
    );
  }

  const text = label ?? shortOf(kind, full);
  const path = targetOf(kind, full, traceId.trim(), llm);

  // 有 ID 但缺跳转所需的前提（span 缺 traceId）：同样不给可点链接。
  if (!path) {
    return (
      <span
        data-testid={testId}
        data-entity-missing="1"
        title={`${name} ${full} 缺少所属 trace，无法定位`}
        className={
          'inline-flex items-center gap-1 rounded-ctl border border-line px-1.5 py-0.5 text-note text-t3 ' +
          className
        }
      >
        <span>{name}</span>
        <span className="max-w-[14rem] truncate font-mono">{text}</span>
      </span>
    );
  }

  const copy = async () => {
    const ok = await copyText(full);
    if (!ok) {
      toast(`复制失败：请手动选中 ${full}`);
      return;
    }
    setCopied(true);
    toast(`已复制${name} ID`);
    window.setTimeout(() => setCopied(false), 1200);
  };

  return (
    <span
      className={
        'group relative inline-flex max-w-[18rem] items-stretch rounded-ctl border border-line bg-surface-2 text-note hover:border-primary ' +
        className
      }
      data-testid={testId}
    >
      <a
        href={hrefFor(path, loc.search)}
        data-testid={`${testId}-link`}
        data-entity-id={full}
        aria-label={`${name} ${full}，点击打开${name}详情`}
        title={full}
        className="inline-flex min-w-0 items-center gap-1 rounded-l-ctl py-0.5 pl-1.5 pr-1 text-t1 focus-visible:outline-2 focus-visible:outline-primary hover:text-primary"
      >
        <span className="shrink-0 text-t3">{name}</span>
        <span className="truncate font-mono">{text}</span>
      </a>
      <button
        type="button"
        data-testid={`${testId}-copy`}
        aria-label={`复制${name} ID ${full}`}
        title={`复制${name} ID`}
        onClick={() => { void copy(); }}
        // 复制是芯片的固定动作，做成芯片右端的一格而不是 hover 才浮出的独立按钮：
        // 鼠标不用先找按钮，芯片也不会因为按钮出现/消失而抖动。
        className="inline-flex w-6 shrink-0 items-center justify-center rounded-r-ctl border-l border-line/70 text-t3 transition-colors hover:bg-surface-3 hover:text-t1 focus-visible:outline-2 focus-visible:outline-primary min-h-[24px] min-w-[24px]"
      >
        {/* 图标用数字 size：只用 h-3/w-3 时仍会被 flex 压窄（实测 2.75×11.25） */}
        {copied ? <Check size={12} className="shrink-0" /> : <Copy size={12} className="shrink-0" />}
      </button>
      {/* hover / 键盘聚焦时浮出完整 ID（短 ID 只是省地方，复制和核对都要全 ID） */}
      <span
        role="tooltip"
        data-testid={`${testId}-full`}
        className="pointer-events-none absolute top-full left-0 z-50 mt-1 hidden max-w-[26rem] rounded-ctl border border-line bg-surface px-2 py-1 font-mono text-note break-all text-t1 shadow group-focus-within:block group-hover:block"
      >
        {full}
      </span>
    </span>
  );
}

/**
 * 日志详情抽屉标题下方的「关联」区：把日志里的一等字段 trace_id / span_id 变成可跳芯片。
 *
 * 放在本文件而不是抽屉里，是因为它只是「芯片 + 缺失说明」的组合，没有自己的状态；
 * 抽屉只多一行 import 与一行渲染，避免为了两个芯片去改一个 300 行的既有组件。
 */
export function LogRelatedEntities({ row }: { row: LogRecord }) {
  const traceId = (row.trace_id ?? '').trim();
  const spanId = (row.span_id ?? '').trim();
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5" data-testid="log-entity-links">
      <span className="text-note text-t3">关联</span>
      <EntityChip kind="trace" id={traceId} />
      <EntityChip kind="span" id={spanId} traceId={traceId} />
      {traceId ? null : (
        <span className="text-note text-t3" data-testid="log-entity-empty">
          该日志不是从 trace 上下文写入的（没有 trace_id），跳不到链路
        </span>
      )}
    </div>
  );
}
