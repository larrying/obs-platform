// P3 详情抽屉：行点击 → 右侧抽屉（不跳页），URL ?activeId= 可深链。
//
// 照搬 SigNoz LogDetail：header 有 severity/时间与上一条/下一条、正文按
// resource / attributes / body 分组、可展开「上下文」±10 行并高亮锚点；
// 改造：过滤动作只提供后端真正支持的 severity / service（不支持 host 过滤，
// 因为后端会静默忽略它，数字会对不上）。
import { useEffect, useRef, useState } from 'react';
import {
  Badge,
  Button,
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  Skeleton,
} from '@obs/ui';
import { ArrowDown, ArrowUp, ChevronDown, Link2 } from 'lucide-react';
import { tsFull, toast } from '../../ui';
import { copyText } from '../../lib/clipboard';
import { AskAI } from '../AskAI';
import { LogRelatedEntities } from '../EntityChip';
import { chipToDsl, type FilterChip, type LogRecord } from '../../data/logs';
import { attrEntries, formatAttr, hostOf, logTime, podOf, serviceOf, severityColor, severityTone } from './format';
import { useLogContext, useLogRecord } from './useLogQuery';

function KVGroup({ title, entries, testId }: { title: string; entries: [string, unknown][]; testId: string }) {
  return (
    <section className="rounded-ctl border border-line" data-testid={testId}>
      <div className="border-b border-line bg-surface-2 px-3 py-1.5 text-note font-medium text-t2">
        {title}
        <span className="ml-1.5 text-t3">({entries.length})</span>
      </div>
      {entries.length ? (
        <dl className="divide-y divide-line">
          {entries.map(([k, v]) => (
            <div key={k} className="grid grid-cols-[180px_minmax(0,1fr)] gap-2 px-3 py-1 text-note">
              <dt className="truncate font-mono text-t3" title={k}>
                {k}
              </dt>
              <dd className="font-mono break-all text-t1">{formatAttr(v)}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <div className="px-3 py-2 text-note text-t3">（无）</div>
      )}
    </section>
  );
}

export interface LogDetailDrawerProps {
  activeId: string;
  /** 当前结果集：用来定位行与上下切换（深链到结果之外时用 context 接口补）。 */
  rows: LogRecord[];
  onClose: () => void;
  onMove: (delta: 1 | -1) => void;
  onFilterValue: (chip: FilterChip) => void;
}

export function LogDetailDrawer(p: LogDetailDrawerProps) {
  const local = p.rows.find(r => r.id === p.activeId);
  const missing = !local && !!p.activeId;
  const fetched = useLogRecord(p.activeId, missing);
  const row = local ?? fetched.row;

  const [ctxOpen, setCtxOpen] = useState(false);
  const ctx = useLogContext(p.activeId, 10, 10, ctxOpen && !!row);
  const anchorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setCtxOpen(false);
  }, [p.activeId]);

  useEffect(() => {
    if (ctxOpen && ctx.rows.length) anchorRef.current?.scrollIntoView({ block: 'center' });
  }, [ctxOpen, ctx.rows]);

  const index = p.rows.findIndex(r => r.id === p.activeId);
  const service = row ? serviceOf(row) : '';

  return (
    <Drawer
      open
      onOpenChange={open => {
        if (!open) p.onClose();
      }}
    >
      <DrawerContent className="max-w-3xl" aria-describedby={undefined}>
        <DrawerHeader>
          <div className="flex items-center gap-2">
            {row ? (
              <>
                <Badge variant={severityTone(row.severity)}>{row.severity}</Badge>
                <DrawerTitle className="text-ctl">{tsFull(row.timestamp_ms)}</DrawerTitle>
              </>
            ) : (
              <DrawerTitle className="text-ctl">日志详情</DrawerTitle>
            )}
            <span className="ml-auto flex items-center gap-1 pr-1">
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                disabled={index <= 0}
                onClick={() => p.onMove(-1)}
                title="上一条（k）"
                aria-label="上一条"
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                disabled={index < 0 || index >= p.rows.length - 1}
                onClick={() => p.onMove(1)}
                title="下一条（j）"
                aria-label="下一条"
              >
                <ArrowDown className="h-3.5 w-3.5" />
              </Button>
            </span>
          </div>
          <DrawerDescription>
            {index >= 0 ? `第 ${index + 1} / ${p.rows.length} 条 · ` : ''}
            {row ? `${service} · ${hostOf(row)} · ${podOf(row)}` : `id ${p.activeId}`}
          </DrawerDescription>
          {/* P4 关联区：trace_id / span_id → 链路芯片（无则显示「—」并说明不是 trace 上下文写入的） */}
          {row ? <LogRelatedEntities row={row} /> : null}
          {row ? (
            <div className="mt-1 flex flex-wrap items-center gap-1">
              <Button
                variant="outline"
                size="sm"
                className="h-6 px-2 text-note"
                onClick={() => p.onFilterValue({ field: 'severity', op: '=', value: row.severity })}
                title={chipToDsl({ field: 'severity', op: '=', value: row.severity })}
              >
                过滤 severity={row.severity}
              </Button>
              {service ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-6 px-2 text-note"
                  onClick={() => p.onFilterValue({ field: 'service', op: '=', value: service })}
                  title={chipToDsl({ field: 'service', op: '=', value: service })}
                >
                  过滤 service={service}
                </Button>
              ) : null}
              <Button
                variant="ghost"
                size="sm"
                className="h-6 gap-1 px-2 text-note"
                onClick={() => {
                  void copyText(location.href).then(ok => toast(ok ? '已复制当前日志链接（含 activeId）' : '复制失败：请手动选中地址栏链接'));
                }}
                title="复制包含这条日志的链接"
              >
                <Link2 className="h-3 w-3" />
                复制链接
              </Button>
              <AskAI
                label="问这条日志"
                entity={{ kind: '日志', label: `${service} · ${row.severity}`, to: '/logs?filter=' + encodeURIComponent(chipToDsl({ field: 'service', op: '=', value: service })) }}
                prompt={`日志（${row.severity} · ${service} · ${logTime(row.timestamp_ms)}）：${row.body.slice(0, 200)}。这条日志说明什么问题？下一步怎么查？`}
                facts={{ chips: [row.severity, service].filter(Boolean) }}
              />
            </div>
          ) : null}
        </DrawerHeader>

        <DrawerBody>
          {!row ? (
            fetched.loading ? (
              <div className="flex flex-col gap-2" aria-busy="true">
                <Skeleton className="h-16 w-full" />
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-24 w-full" />
              </div>
            ) : fetched.error ? (
              <div className="rounded-ctl border border-bad/40 bg-bad/10 px-3 py-2 text-note text-bad" role="alert">
                加载这条日志失败（{fetched.error.status || '网络'}）：{fetched.error.message}
              </div>
            ) : (
              <div className="rounded-ctl border border-line bg-surface-2 px-3 py-2 text-note text-t2">
                没有找到 id 为 <span className="font-mono">{p.activeId}</span> 的日志：可能已超出保留期，或链接里的 id 有误。
              </div>
            )
          ) : (
            <div className="flex flex-col gap-3">
              <section>
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-note font-medium text-t2">body</span>
                  <span className="font-mono text-note text-t3">{row.severity_number}</span>
                </div>
                <pre
                  data-testid="logs-drawer-body"
                  className="m-0 rounded-ctl border border-line bg-surface-2 p-3 font-mono text-note leading-relaxed break-all whitespace-pre-wrap text-t1"
                >
                  {row.body}
                </pre>
              </section>

              <section className="rounded-ctl border border-line" data-testid="logs-context">
                <div className="flex items-center gap-2 border-b border-line bg-surface-2 px-3 py-1.5">
                  <span className="text-note font-medium text-t2">上下文</span>
                  <span className="text-note text-t3">同服务前后各 10 条</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="ml-auto h-6 gap-1 px-2 text-note"
                    onClick={() => setCtxOpen(o => !o)}
                    data-testid="logs-context-toggle"
                  >
                    <ChevronDown className={'h-3 w-3 transition-transform ' + (ctxOpen ? 'rotate-180' : '')} />
                    {ctxOpen ? '收起' : '查看上下文'}
                  </Button>
                </div>
                {ctxOpen ? (
                  ctx.loading ? (
                    <div className="flex flex-col gap-1 p-2" aria-busy="true">
                      {Array.from({ length: 6 }).map((_, i) => (
                        <Skeleton key={i} className="h-4 w-full" />
                      ))}
                    </div>
                  ) : ctx.error ? (
                    <div className="flex items-center gap-2 px-3 py-2 text-note text-bad" role="alert">
                      <span>
                        上下文加载失败（{ctx.error.status || '网络'}）：{ctx.error.message}
                      </span>
                      <button type="button" className="text-primary hover:underline" onClick={ctx.retry}>
                        重试
                      </button>
                    </div>
                  ) : (
                    <div className="max-h-72 overflow-auto" data-testid="logs-context-list">
                      {ctx.rows.map(r => {
                        const anchor = r.id === row.id;
                        return (
                          <div
                            key={r.id}
                            ref={anchor ? anchorRef : undefined}
                            data-testid={anchor ? 'logs-context-anchor' : undefined}
                            className={
                              'flex gap-2 px-3 py-[3px] font-mono text-note ' +
                              (anchor ? 'bg-primary/10 text-t1' : 'text-t2')
                            }
                          >
                            <span className="tabular-nums text-t3">{logTime(r.timestamp_ms)}</span>
                            <span className="w-12 shrink-0 font-semibold" style={{ color: severityColor(r.severity) }}>
                              {r.severity}
                            </span>
                            <span className="min-w-0 truncate">{r.body}</span>
                            {anchor ? <span className="ml-auto shrink-0 text-note text-primary">锚点</span> : null}
                          </div>
                        );
                      })}
                      {ctx.rows.length === 0 ? <div className="px-3 py-2 text-note text-t3">没有上下文（锚点不在当前日志源里）。</div> : null}
                    </div>
                  )
                ) : null}
              </section>

              <KVGroup title="resource" entries={attrEntries(row.resource)} testId="logs-resource" />
              <KVGroup title="attributes" entries={attrEntries(row.attributes)} testId="logs-attributes" />
              <KVGroup
                title="标识"
                entries={[
                  ['id', row.id],
                  ['severity_number', row.severity_number],
                  ['timestamp_ms', row.timestamp_ms],
                ]}
                testId="logs-identity"
              />
            </div>
          )}
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  );
}
