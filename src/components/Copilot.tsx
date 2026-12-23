// AI 助手（Copilot）：上下文感知 + SSE 流式；没有模型时用「离线分析」直接读后端出结论。
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi } from '../data/agentApi';
import { Md } from './Md';
import { toast } from '../ui';
import { copyText } from '../lib/clipboard';
import { enqueueFeedback } from '../lib/annotations';
import { getCopilotFacts, subscribeCopilotFacts, type CopilotEntity } from '../data/copilot';

interface Step { index: number; tool?: string; duration_ms?: number; summary?: string; error?: string }
interface MsgAction { label: string; to?: string; query?: string; kind?: string; queue?: string; trace_id?: string }
interface Msg { role: 'user' | 'assistant'; text: string; refs?: string[]; followups?: string[]; steps?: Step[]; actions?: MsgAction[] }

const SUGGEST: Record<string, string[]> = {
  traces: ['这批错误集中在哪个服务？', '最慢的三个工具是什么？', '错误率和昨天比怎么样？'],
  trace: ['这条链路卡在哪一步？', '和健康基线差多少？', '哪个 span 是根因？'],
  problems: ['现在最该先处理哪个问题？', '这些问题有共同的根因吗？', '哪些问题影响面最大？'],
  problem: ['根因是什么？有证据吗？', '影响面有多大？', '先做什么能止血？'],
  alerts: ['有哪些活跃告警？', '这条规则为什么反复触发？'],
  quality: ['评估通过率怎么样？', '哪些评估器最不稳定？'],
  platform: ['成本主要花在哪？', '哪个模型最贵？'],
  overview: ['现在系统健康吗？', '错误率为什么升高？', '成本花在哪？'],
};

function parseWin(w: string): number {
  const m = /^(\d+)([hdm])$/.exec(w);
  if (!m) return 3 * 3600_000;
  const n = Number(m[1]);
  return m[2] === 'h' ? n * 3600_000 : m[2] === 'd' ? n * 86400_000 : n * 60_000;
}

// 路由是复数（problems/alerts），后端 pack 只认单数
function singular(kind: string): string {
  const map: Record<string, string> = {
    problems: 'problem', alerts: 'alert', traces: 'trace', sessions: 'session',
    apps: 'app', experiments: 'experiment', prompts: 'prompt',
  };
  return map[kind] ?? kind;
}

// 从 hash 里取出路由和查询参数，作为“我在看什么”的上下文
function useContextPack() {
  const hash = window.location.hash.replace(/^#\/?/, '');
  const [path, qs] = hash.split('?');
  const sp = new URLSearchParams(qs ?? '');
  const seg = path.split('/');
  return {
    type: sp.get('type') ?? '',
    route: path || 'overview',
    kind: seg[0] ?? '',
    id: seg[1] ?? '',
    filter: sp.get('filter') ?? sp.get('query') ?? '',
    win: sp.get('win') ?? '',
    service: sp.get('service') ?? '',
    tab: sp.get('tab') ?? '',
    group: sp.get('group') ?? '',
    from: sp.get('from') ?? '',
    to: sp.get('to') ?? '',
  };
}

// 页面 → 面板里展示的“你在看什么”与快捷动作（与菜单/关键流程联动）
const PAGE_META: Record<string, { title: string; actions: [string, string][] }> = {
  overview: { title: '概览', actions: [['看活跃问题', '/apm/exceptions'], ['看服务地图', '/apm/service-map']] },
  apps: { title: '服务', actions: [['看链路', '/apm/traces'], ['看错误追踪', '/apm/exceptions']] },
  traces: { title: '链路探索', actions: [['按服务分组', '/apm/traces?group=service'], ['看错误链路', '/apm/traces?filter=status%3Aerror']] },
  trace: { title: '链路详情', actions: [['看服务页', '/apm/services'], ['看同窗口错误', '/apm/exceptions']] },
  problems: { title: '错误追踪', actions: [['看服务地图', '/apm/service-map'], ['看链路', '/apm/traces']] },
  problem: { title: '问题详情', actions: [['看受影响服务', '/apm/services'], ['看窗口对比', '/apm/exceptions']] },
  alerts: { title: '监控器', actions: [['看告警投递', '/alerts?tab=deliveries'], ['看 SLO', '/slo']] },
  alert: { title: '告警详情', actions: [['看监控器', '/alerts'], ['看错误聚类', '/apm/exceptions']] },
  quality: { title: '评估中心', actions: [['看低分样本', '/quality?tab=scores'], ['看 Prompt 版本', '/quality?tab=prompts']] },
  'llm/traces': { title: 'LLM 链路', actions: [['按智能体看时序', '/apm/traces?panel=timeseries&filter=kind%3Allm&group=agent'], ['看评估', '/quality?tab=scores']] },
  sessions: { title: '会话', actions: [['看 LLM 链路', '/llm/traces'], ['看评估', '/quality']] },
  agent: { title: 'Agent', actions: [['看 LLM 链路', '/llm/traces'], ['看会话', '/sessions']] },
  annotations: { title: '标注队列', actions: [['去 LLM 链路挑样本', '/llm/traces'], ['看评分记录', '/quality?tab=scores']] },
  logs: { title: '日志探索', actions: [['看服务', '/apm/services'], ['看指标', '/metrics']] },
  metrics: { title: '指标探索', actions: [['看主机', '/hosts'], ['看成本', '/cost']] },
  hosts: { title: '主机', actions: [['看容器', '/containers'], ['看指标', '/metrics']] },
  containers: { title: '容器', actions: [['看主机', '/hosts'], ['看日志', '/logs']] },
  databases: { title: '数据库', actions: [['看链路', '/apm/traces'], ['看指标', '/metrics']] },
  middleware: { title: '中间件', actions: [['看链路', '/apm/traces'], ['看指标', '/metrics']] },
  cost: { title: '成本与用量', actions: [['按模型看链路', '/llm/traces'], ['看存储', '/platform/storage']] },
  'platform/storage': { title: '存储与保留', actions: [['看成本', '/cost'], ['看数据源', '/datasources']] },
  'platform/access': { title: '访问与审计', actions: [['看数据源', '/datasources'], ['看存储', '/platform/storage']] },
  datasources: { title: '接入与数据源', actions: [['跑接入自检', '/datasources?tab=onboard'], ['看采集管道', '/datasources?tab=pipeline']] },
  topology: { title: '服务地图', actions: [['看链路', '/apm/traces'], ['看错误追踪', '/apm/exceptions']] },
};

// 每个页面的“试试问”带一句解释，空态不再只是四个裸按钮
const SUGGEST_HINT: Record<string, string> = {
  '这批错误集中在哪个服务？': '按错误 span 聚合服务',
  '最慢的三个工具是什么？': '看工具耗时排行',
  '错误率和昨天比怎么样？': '对比上一周期',
  '这条链路卡在哪一步？': '读瀑布与瓶颈 span',
  '和健康基线差多少？': '和同类链路比延迟',
  '哪个 span 是根因？': '定位首个异常 span',
  '现在最该先处理哪个问题？': '按影响面排序',
  '这些问题有共同的根因吗？': '聚类根因',
  '哪些问题影响面最大？': '按受影响请求数',
  '根因是什么？有证据吗？': '读根因与证据链',
  '影响面有多大？': '看受影响服务/模型',
  '先做什么能止血？': '给出可执行动作',
  '有哪些活跃告警？': '读当前 open 告警',
  '这条规则为什么反复触发？': '看触发历史与阈值',
  '评估通过率怎么样？': '按评估器看通过率',
  '哪些评估器最不稳定？': '看分数波动',
  '成本主要花在哪？': '按 Agent/模型分摊',
  '哪个模型最贵？': '按模型看单价×token',
  '现在系统健康吗？': '读错误率/延迟/成本',
  '错误率为什么升高？': '找错误集中的服务',
  '成本花在哪？': '按 Agent 看成本',
};

const REF_LABEL: Record<string, string> = { trace: '链路', problem: '问题', alert: '告警' };

export default function Copilot() {
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<{ enabled: boolean; model?: string; base_url?: string; mode?: string } | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [steps, setSteps] = useState<Step[]>([]);
  const [ctxKey, setCtxKey] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const esRef = useRef<EventSource | null>(null);
  const sendRef = useRef<((t: string) => void) | null>(null);
  const [retryQ, setRetryQ] = useState('');
  const [stepsOpen, setStepsOpen] = useState(true);
  const [copied, setCopied] = useState(-1);

  const [entity, setEntity] = useState<CopilotEntity | null>(null);
  const ctx = useMemo(() => useContextPack(), [ctxKey, open]);
  // 从列表页的行内提问时，URL 没有 id；用 entity.to 里的 /problems/<id> 等补上，
  // 这样"这个问题根因是什么"才会走实体路径而不是通用分析。
  const effCtx = useMemo(() => {
    if (!entity) return ctx;
    const m = /^\/(problems|alerts|trace)\/([^?]+)/.exec(entity.to);
    if (!m) return ctx;
    const kind = m[1] === 'trace' ? 'trace' : m[1] === 'problems' ? 'problem' : 'alert';
    return { ...ctx, kind, id: decodeURIComponent(m[2]) };
  }, [ctx, entity]);
  const [facts, setFacts] = useState<string[]>(() => getCopilotFacts().chips);
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  useEffect(() => subscribeCopilotFacts(() => setFacts(getCopilotFacts().chips)), []);

  useEffect(() => {
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<{ prompt?: string; send?: boolean; entity?: CopilotEntity }>).detail;
      setOpen(true);
      setCtxKey(k => k + 1);
      if (detail?.entity) setEntity(detail.entity);
      if (detail?.prompt) {
        // 内嵌「问 AI」直接发问；否则只预填，让用户还能改
        if (detail.send) setTimeout(() => sendRef.current?.(detail.prompt!), 60);
        else setInput(detail.prompt);
      }
    };
    window.addEventListener('copilot:open', onOpen);
    const onHash = () => setCtxKey(k => k + 1);
    window.addEventListener('hashchange', onHash);
    return () => { window.removeEventListener('copilot:open', onOpen); window.removeEventListener('hashchange', onHash); };
  }, []);

  useEffect(() => {
    fetch('/api/v1/ai/status').then(r => r.json()).then(setStatus).catch(() => setStatus({ enabled: false }));
  }, []);
  useEffect(() => { boxRef.current?.scrollTo({ top: 1e9 }); }, [msgs]);
  useEffect(() => { if (!open) esRef.current?.close(); }, [open]);
  // 快捷键：Alt+K 开合助手（⌘K 已给全局搜索，避免抢键）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); setOpen(o => !o); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Esc 收起面板（标题里承诺了就真做）
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  // 会话留在 sessionStorage：刷新页面不丢
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem('obs:copilot');
      if (saved) setMsgs(JSON.parse(saved) as Msg[]);
    } catch { /* ignore */ }
  }, []);
  useEffect(() => {
    try { sessionStorage.setItem('obs:copilot', JSON.stringify(msgs.slice(-20))); } catch { /* ignore */ }
  }, [msgs]);

  const push = (m: Msg) => setMsgs(x => [...x, m]);
  const patchLast = (fn: (m: Msg) => Msg) => setMsgs(x => {
    const copy = x.slice();
    const last = copy.length - 1;
    if (last >= 0) copy[last] = fn(copy[last]);
    return copy;
  });

  // ---------- 离线分析：没有模型也能给出真结论（读的是同一批接口） ----------
  const offline = async (kind: 'problems' | 'alert' | 'alertctx' | 'slow' | 'cost' | 'errors') => {
    setBusy(true);
    setSteps([]);
    const steps: Step[] = [];
    let text = '';
    let refs: string[] = [];
    let followups: string[] = [];
    let actions: MsgAction[] = [];
    try {
      if (kind === 'problems') {
        steps.push({ index: 1, tool: 'GET /problems', summary: '拉当前问题列表' });
        const r = await agentApi.problems('24h');
        const open_ = (r.problems ?? []).filter(p => p.status !== 'closed');
        text = open_.length
          ? `当前有 ${open_.length} 个未恢复问题（24h）。按影响面排序：\n` +
            open_.slice(0, 4).map((p, i) => `${i + 1}. ${p.title} — ${p.impact ?? '影响面未知'}（${p.severity}）`).join('\n')
          : '24 小时内没有未恢复的问题。';
        refs = open_.slice(0, 4).map(p => 'problem:' + p.id);
        followups = ['哪些问题影响面最大？', '现在错误率是多少？'];
        actions = [{ label: '看错误链路', to: '/apm/traces?filter=' + encodeURIComponent('status:error') }, { label: '看服务地图', to: '/apm/service-map' }];
      } else if (kind === 'alert' || kind === 'alertctx') {
        steps.push({ index: 1, tool: 'GET /alerts', summary: '活跃告警' });
        const r = await agentApi.alerts('24h');
        const act = (r.alerts ?? []).filter(x => x.status === 'open');
        if (!act.length) text = '24 小时内没有活跃告警。';
        else {
          text = `有 ${act.length} 条活跃告警：\n` + act.slice(0, 5).map(a => `· ${a.rule_name}：${a.message}`).join('\n');
          refs = act.slice(0, 4).map(a => 'alert:' + a.id);
        }
        followups = ['这些问题有共同根因吗？', '成本花在哪？'];
        actions = [{ label: '看告警记录', to: '/alerts' }, { label: '看投递记录', to: '/alerts?tab=channels' }];
      } else if (kind === 'slow') {
        steps.push({ index: 1, tool: 'GET /traces?order=duration', summary: '找最慢链路' });
        const r = await agentApi.tracesQuery('6h', 'duration:>3000', 5);
        const list = r.traces ?? [];
        text = list.length
          ? `近 6 小时有 ${r.total ?? list.length} 条 >3s 的链路。最慢几条：\n` +
            list.slice(0, 3).map(t => `· ${t.service} ${t.name} ${Math.round(t.duration_ms)}ms（${t.error_count ? t.error_count + ' 个错误' : '无错误'}）`).join('\n') +
            '\n建议先看第一条瀑布，定位是模型调用还是工具在等。'
          : '近 6 小时没有超过 3s 的链路。';
        refs = list.slice(0, 3).map(t => 'trace:' + t.trace_id);
        followups = ['这条链路卡在哪一步？', '错误集中在哪个服务？'];
        actions = [
          ...(list[0] ? [{ label: '打开最慢链路', to: '/apm/traces/' + list[0].trace_id } as MsgAction] : []),
          { label: '按服务看延迟', to: '/apm/traces?group=service' } as MsgAction,
        ];
      } else if (kind === 'cost') {
        steps.push({ index: 1, tool: 'GET /platform/cost', summary: '成本分摊' });
        const c = await agentApi.cost('24h');
        const top = (c.by_agent ?? [])[0];
        const models = (c.by_model ?? []).filter(m => Number(m.cost_usd ?? 0) > 0).slice(0, 3);
        text = `近 24 小时总成本 $${Number(c.total_cost_usd ?? 0).toFixed(2)}。\n` +
          (top ? `最贵 Agent：${top.key} $${Number(top.cost_usd ?? 0).toFixed(2)}（${(Number(top.share ?? 0)).toFixed(1)}%）\n` : '') +
          (models.length ? '模型分摊：\n' + models.map(m => `· ${m.key} $${Number(m.cost_usd ?? 0).toFixed(2)}`).join('\n') : '');
        followups = ['哪个模型最贵？', '降本从哪里下手？'];
        actions = [{ label: '看成本拆分', to: '/cost' }, { label: '按智能体看链路', to: '/llm/traces?group=agent' }];
      } else {
        steps.push({ index: 1, tool: 'GET /facets', summary: '错误分布' });
        const f = await agentApi.facets('6h', 'status:error');
        const svc = f.facets.find(g => g.field === 'service');
        const kinds = f.facets.find(g => g.field === 'kind');
        text = '按错误 span 统计的服务分布：\n' +
          (svc?.items ?? []).slice(0, 4).map(i => `· ${i.value}：${i.count} 次（错误率 ${(i.rate ?? 0).toFixed(1)}%）`).join('\n') +
          (kinds ? '\n\n按类型：' + (kinds.items ?? []).slice(0, 3).map(i => `${i.value} ${i.count}`).join('、') : '');
        followups = ['最慢的三个工具是什么？', '现在最该先处理哪个问题？'];
        actions = [{ label: '应用 status:error 筛选', query: 'status:error' }, { label: '看错误追踪', to: '/apm/exceptions' }];
      }
    } catch (e) {
      text = '分析失败：' + String((e as Error).message ?? e);
    }
    setSteps(steps);
    patchLast(m => ({ ...m, text, refs, followups, actions }));
    setBusy(false);
  };

  const suggests = (SUGGEST[ctx.kind] ?? SUGGEST.traces).slice(0, 3);

  // 在实体详情页提问时，先答“这个对象”的问题（问题根因/告警上下文/这条链路）
  const entityAnswer = async (q: string): Promise<boolean> => {
    const k = singular(effCtx.kind);
    if (!effCtx.id) return false;
    const wantRoot = /根因|为什么|原因|证据|影响/.test(q);
    try {
      if (k === 'problem' && wantRoot) {
        setSteps([{ index: 1, tool: 'GET /problems/{id}', summary: '读根因与证据' }]);
        const c = await agentApi.problemContext(effCtx.id);
        const rc = c.root_cause ?? {};
        const h = rc.hypotheses?.[0];
        patchLast(m => ({
          ...m,
          text: `${c.problem.title}\n\n${rc.summary ?? c.problem.root_cause ?? '暂无根因'}` +
            (h ? `\n\n首要候选（置信度 ${(h.confidence * 100).toFixed(0)}%）：${h.title}\n${h.detail}` : '') +
            (rc.root_entity ? `\n\n根因实体：${rc.root_entity.type}:${rc.root_entity.name}` : ''),
          refs: [`problem:${c.problem.id}`, ...(rc.first_bad?.trace_id ? [`trace:${rc.first_bad.trace_id}`] : [])],
          followups: ['影响面有多大？', '先做什么能止血？'],
        }));
        return true;
      }
      if (k === 'alert' && wantRoot) {
        setSteps([{ index: 1, tool: 'GET /alerts/{id}/context', summary: '读告警上下文' }]);
        const c = await agentApi.alertContext(effCtx.id);
        patchLast(m => ({
          ...m,
          text: `${c.alert.rule_name}：${c.alert.message}\n\n${c.root_cause?.summary ?? '暂无根因归纳'}` +
            ((c.errors ?? []).length ? `\n\n主要错误：${(c.errors ?? []).slice(0, 3).map(e => `${e.type}（${e.count} 次）`).join('、')}` : ''),
          refs: [`alert:${c.alert.id}`, ...(c.traces?.[0] ? [`trace:${c.traces[0].trace_id}`] : [])],
          followups: ['这些问题有共同根因吗？', '成本花在哪？'],
        }));
        return true;
      }
      if (k === 'trace' && (wantRoot || /卡|慢|哪一步|瓶颈/.test(q))) {
        setSteps([{ index: 1, tool: 'GET /traces/{id}', summary: '读瀑布与瓶颈' }]);
        const d = await agentApi.trace(effCtx.id);
        const bn = (d as unknown as { bottleneck?: { span_id?: string; name?: string; service?: string; self_ms?: number } }).bottleneck;
        patchLast(m => ({
          ...m,
          text: bn
            ? `这条链路最耗时的是 ${bn.name}（${bn.service}），自身耗时 ${Math.round(bn.self_ms ?? 0)}ms。\n建议先看它的输入输出，再决定是模型还是工具在等。`
            : '这条链路没有明显的单点瓶颈，耗时分散在多个 span。',
          refs: [`trace:${effCtx.id}`],
          followups: ['和健康基线差多少？', '错误集中在哪个服务？'],
        }));
        return true;
      }
    } catch { /* 回落到通用离线分析 */ }
    return false;
  };

  // 内嵌「问 AI」的提问里带着 trace_id：直接按这条链路回答，别退化成全局 Top N
  const answerTraceID = async (tid: string): Promise<boolean> => {
    try {
      const d = await agentApi.trace(tid);
      const spans = d.spans ?? [];
      const self = d.self_time_ms ?? {};
      // 自耗时最大的 span 才是真正的“卡点”；bottleneck 字段有时是 span_id
      const bySelf = spans.slice().sort((a, b) => (self[b.span_id] ?? 0) - (self[a.span_id] ?? 0))[0];
      const slowest = spans.slice().sort((a, b) => (b.duration_ms ?? 0) - (a.duration_ms ?? 0))[0];
      const bad = spans.filter(sp => sp.status === 'error');
      setSteps([{ index: 1, tool: 'GET /traces/{id}', summary: '读这条链路的瀑布' }]);
      const lines = [
        `这条链路共 ${spans.length} 个 span，总耗时 ${Math.round(d.summary?.duration_ms ?? 0)}ms。`,
      ];
      if (bySelf) {
        const selfMs = Math.round(self[bySelf.span_id] ?? 0);
        lines.push(`自身耗时最多：${bySelf.name}（${bySelf.service}）${selfMs}ms` +
          (bySelf.kind === 'llm' ? `，模型 ${bySelf.model ?? '—'}` : bySelf.kind === 'tool' ? `，工具 ${bySelf.tool_name ?? '—'}` : '') + '。');
      }
      if (slowest && slowest !== bySelf) lines.push(`耗时最长：${slowest.name}（${slowest.service}）${Math.round(slowest.duration_ms ?? 0)}ms。`);
      lines.push(bad.length
        ? `失败 span ${bad.length} 个：${bad.slice(0, 3).map(x => x.name).join('、')}。`
        : '没有失败 span。');
      lines.push('建议先看自身耗时最多那一步的输入输出，再判断是模型慢、工具慢，还是下游等待。');
      patchLast(m => ({
        ...m,
        text: lines.join('\n'),
        refs: [`trace:${tid}`],
        followups: ['和健康基线差多少？', '这条链路的日志在哪看？'],
        actions: [
          { label: '打开这条链路', to: '/apm/traces/' + tid },
          { label: '看同窗口错误', to: '/apm/traces?filter=' + encodeURIComponent('status:error') },
        ],
      }));
      return true;
    } catch { return false; }
  };

  // 没接模型时把问题映射到一种离线分析，避免演示到第二问就 503
  const routeOffline = (q: string): Parameters<typeof offline>[0] => {
    if (/告警|静默|通知/.test(q)) return 'alert';
    if (/成本|花在|贵|省钱|token/i.test(q)) return 'cost';
    if (/慢|延迟|耗时|卡|p95/i.test(q)) return 'slow';
    if (/问题|故障|根因|影响/.test(q)) return 'problems';
    return 'errors';
  };

  const send = async (text?: string) => {
    const q = (text ?? input).trim();
    if (!q || busy) return;
    setInput(''); setSteps([]); setRetryQ(q);
    push({ role: 'user', text: q });
    push({ role: 'assistant', text: '' });
    if (!status?.enabled) {
      // 离线模式：优先回答“当前这个对象”，否则按问题关键词路由；都读后端
      const tid = (q.match(/[0-9a-f]{32}/i) || [])[0] || '';
      const handled = (tid ? await answerTraceID(tid) : false) || await entityAnswer(q);
      if (!handled) await offline(routeOffline(q));
      patchLast(m => ({ ...m, text: m.text + '\n\n（离线分析：未接入模型，以上由规则读后端数据得出）' }));
      return;
    }
    setBusy(true);

    const payload = {
      q,
      route: effCtx.route,
      kind: singular(effCtx.kind),
      id: effCtx.id,
      filter: effCtx.filter,
      from_ms: ctx.from ? Date.now() - parseWin(ctx.from) : 0,
      to_ms: ctx.to ? Date.now() : Date.now(),
      history: msgs.filter(m => m.text).slice(-6).map(m => ({ role: m.role, content: m.text })),
    };
    esRef.current?.close();
    const es = new EventSource('/api/v1/ai/chat?payload=' + encodeURIComponent(JSON.stringify(payload)));
    esRef.current = es;
    es.addEventListener('step_start', (ev) => {
      const st = JSON.parse((ev as MessageEvent).data) as Step;
      setSteps(x => [...x, st]);
    });
    es.addEventListener('step_end', (ev) => {
      const st = JSON.parse((ev as MessageEvent).data) as Step;
      setSteps(x => x.map(s => (s.index === st.index ? { ...s, ...st } : s)));
    });
    es.addEventListener('answer', (ev) => {
      const d = JSON.parse((ev as MessageEvent).data);
      const a = d.answer ?? {};
      // actions 在事件顶层（服务端按引用/路由推导），answer 里没有
      patchLast(m => ({ ...m, text: a.answer ?? '(空回答)', refs: a.refs ?? [], followups: a.followups ?? [], actions: d.actions ?? a.actions ?? [] }));
      setBusy(false);
      es.close();
    });
    es.addEventListener('error', (ev) => {
      let msg = '回答失败';
      try { msg = JSON.parse((ev as MessageEvent).data).message || msg; } catch { /* transport */ }
      patchLast(m => ({ ...m, text: m.text || `[${msg}]` }));
      setBusy(false);
      es.close();
    });
    es.onerror = () => { setBusy(false); es.close(); };
  };

  sendRef.current = send;

  // refs 是可点击的：trace:<id> / problem:<id> / alert:<id>
  const refLink = (r: string) => {
    const [kind, ...rest] = r.split(':');
    const id = rest.join(':');
    if (!id || id === '(unknown)' || id === 'unknown') return '';
    if (kind === 'trace') return '/apm/traces/' + id;
    if (kind === 'problem') return '/apm/exceptions/' + id;
    if (kind === 'alert') return '/alerts/' + id;
    if (kind === 'service') return '/apm/services/' + encodeURIComponent(id);
    if (kind === 'host') return '/hosts/' + encodeURIComponent(id);
    if (kind === 'container') return '/containers/' + encodeURIComponent(id);
    if (kind === 'log') return '/logs?q=' + encodeURIComponent(id);
    if (kind === 'db' || kind === 'instance') return '/databases';
    // span:<trace>:<span> → 链路详情并定位到该 span
    if (kind === 'span') {
      const [trace, span] = id.split(':');
      return '/apm/traces/' + trace + (span ? '?span=' + span : '');
    }
    return '';
  };

  // 先按完整路由（llm/traces、quality?tab=evals）匹配，再退回一级段（traces、problems）
  const base = PAGE_META[ctx.route] ?? PAGE_META[ctx.kind || 'overview'] ?? { title: ctx.route, actions: [] as [string, string][] };
  // LLM 服务与普通服务共用一个路由，标题按 ?type= 区分
  const isLLMTraces = ctx.kind === 'traces' && /kind\s*:\s*llm|kind%3Allm/i.test(ctx.filter);
  const pageMeta = ctx.kind === 'apps'
    ? { title: ctx.type === 'llm' ? 'LLM 服务' : ctx.type === 'standard' ? '普通应用' : '服务', actions: base.actions }
    : isLLMTraces
      ? { title: 'LLM 链路', actions: PAGE_META['llm/traces'].actions }
      : base;

  return (
    <>
      <button className={'btn cp-trigger' + (open ? ' on' : '')} onClick={() => setOpen(o => !o)} title="AI 助手（⌘K 里也能唤起）">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden><path d="M8 1.5l1.6 4.4L14 7.5l-4.4 1.6L8 13.5 6.4 9.1 2 7.5l4.4-1.6L8 1.5z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round"/></svg>
        AI 助手
      </button>
      {open && (
        <>
        <div className="cp2-mask" onClick={() => setOpen(false)} />
        <aside className="cp2" role="dialog" aria-label="AI 助手">
          <header className="cp2-head">
            <div className="cp2-mark" aria-hidden>✦</div>
            <div className="cp2-title">
              <div className="cp2-name">AI 助手</div>
              <div className="cp2-sub">
                {status?.enabled ? (status.model || '已接入模型') : '离线分析 · 读后端真数据'}
              </div>
            </div>
            <span className="spacer" />
            {msgs.length > 0 && (
              <button className="btn btn-ghost cp2-icon" title="清空对话"
                onClick={() => { setMsgs([]); setSteps([]); sessionStorage.removeItem('obs:copilot'); }}>清空</button>
            )}
            <button className="btn btn-ghost cp2-icon" title="收起（Esc）" onClick={() => setOpen(false)}>✕</button>
          </header>

          <div className="cp2-ctx">
            <span className="cp2-ctx-k">正在看</span>
            <span className="cp2-ctx-v">{pageMeta.title}</span>
            {ctx.id && !PAGE_META[ctx.route] && <span className="cp2-ctx-route mono">{ctx.route}</span>}
            {ctx.filter && <span className="cp2-ctx-q mono" title={ctx.filter}>{ctx.filter}</span>}
            {ctx.service && !ctx.filter && <span className="cp2-ctx-q mono">service:{ctx.service}</span>}
            {ctx.win && <span className="cp2-ctx-dim">{ctx.win}</span>}
            {entity && (
              <button className="cp2-entity" title="打开这个对象" onClick={() => { nav(entity.to); setOpen(false); }}>
                <span className="cp2-entity-k">{entity.kind}</span>{entity.label}<span aria-hidden>→</span>
              </button>
            )}
            {facts.slice(0, 3).map(f => <span key={f} className="cp2-ctx-fact">{f}</span>)}
          </div>

          <div className="cp2-body" ref={boxRef}>
            {msgs.length === 0 && (
              <div className="cp2-empty">
                <div className="cp2-hello">
                  {status?.enabled ? '问点什么，我会引用具体链路和问题。' : '没接模型也能用：下面每个入口都是直接读后端数据得出的结论。'}
                </div>
                <div className="cp2-sec">
                  <span className="cp2-sec-t">在这个页面可以问</span>
                  {suggests.map(s => (
                    <button key={s} className="cp2-sug" onClick={() => send(s)}>
                      <span className="cp2-sug-t">{s}</span>
                      {SUGGEST_HINT[s] && <span className="cp2-sug-s">{SUGGEST_HINT[s]}</span>}
                    </button>
                  ))}
                </div>
                {pageMeta.actions.length > 0 && (
                  <div className="cp2-sec">
                    <span className="cp2-sec-t">从这里去</span>
                    <div className="cp2-actions">
                      {pageMeta.actions.map(([label, to]) => (
                        <button key={label} className="cp2-action" onClick={() => { nav(to); setOpen(false); }}>
                          {label}<span aria-hidden>→</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {msgs.map((m, i) => {
              const last = i === msgs.length - 1;
              const pending = busy && last && m.role === 'assistant' && !m.text;
              return (
                <div key={i} className={'cp2-msg ' + m.role}>
                  <div className="cp2-avatar" aria-hidden>{m.role === 'user' ? '我' : '✦'}</div>
                  <div className="cp2-bubble">
                    {pending ? (
                      <div className="cp2-typing" aria-label="正在分析"><i /><i /><i /></div>
                    ) : (
                      (() => {
                        const LONG = 620;
                        const isLong = m.role === 'assistant' && m.text.length > LONG;
                        const showAll = expanded[i] || !isLong;
                        const body = showAll ? m.text : m.text.slice(0, LONG) + '…';
                        return (
                          <>
                            <div className="cp2-text">{m.role === 'assistant' ? <Md text={body} /> : body}</div>
                            {isLong && (
                              <button className="cp2-mini cp2-more" onClick={() => setExpanded(x => ({ ...x, [i]: !showAll }))}>
                                {showAll ? '收起' : `展开全部（共 ${m.text.length} 字）`}
                              </button>
                            )}
                          </>
                        );
                      })()
                    )}
                    {m.role === 'assistant' && !pending && m.text && (
                      <div className="cp2-tools">
                        <button className="cp2-mini" title="复制回答"
                          onClick={() => { void copyText(m.text).then(ok => { if (!ok) { toast('复制失败：请手动选中回答'); return; } setCopied(i); setTimeout(() => setCopied(-1), 1500); }); }}>
                          {copied === i ? '已复制' : '复制'}
                        </button>
                        {/失败|错误/.test(m.text) && retryQ && (
                          <button className="cp2-mini" onClick={() => send(retryQ)}>重试</button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}

            {steps.length > 0 && (
              <div className="cp2-steps">
                <button className="cp2-steps-h" onClick={() => setStepsOpen(o => !o)} aria-expanded={stepsOpen}>
                  <span className={'cp2-caret' + (stepsOpen ? ' open' : '')} aria-hidden>▸</span>
                  分析步骤 {steps.length}
                  {busy && <span className="cp2-running">进行中</span>}
                </button>
                {stepsOpen && steps.map(st => (
                  <div key={st.index} className={'cp2-step' + (st.error ? ' err' : '')}>
                    <span className="cp2-step-n">{st.index}</span>
                    <span className="cp2-step-tool mono">{st.tool}</span>
                    {st.summary && <span className="cp2-step-sum">{st.summary}</span>}
                    {st.duration_ms != null && <span className="cp2-step-ms">{Math.round(Number(st.duration_ms))}ms</span>}
                  </div>
                ))}
              </div>
            )}

            {(msgs[msgs.length - 1]?.refs ?? []).filter(r => refLink(r) !== '').length > 0 && (
              <div className="cp2-sec cp2-refs">
                <span className="cp2-sec-t">引用（点击跳转）</span>
                <div className="cp2-actions">
                  {(msgs[msgs.length - 1]?.refs ?? []).filter(r => refLink(r) !== '').map(r => {
                    const to = refLink(r);
                    const [kind, ...rest] = r.split(':');
                    return (
                      <button key={r} className="cp2-ref" disabled={!to}
                        onClick={() => { if (to) { nav(to); setOpen(false); } }}>
                        <span className="cp2-ref-k">{REF_LABEL[kind] ?? kind}</span>
                        <span className="mono">{rest.join(':').slice(-10)}</span>
                        {to && <span aria-hidden>→</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {(msgs[msgs.length - 1]?.actions ?? []).length > 0 && (
              <div className="cp2-sec cp2-runs">
                <span className="cp2-sec-t">可以直接做</span>
                <div className="cp2-actions">
                  {(msgs[msgs.length - 1]?.actions ?? []).map(a => (
                    <button key={a.label} className="cp2-runbtn" onClick={async () => {
                      if (a.kind === 'enqueue_annotation' && a.trace_id) {
                        try {
                          const r = await agentApi.enqueueAnnotationsBatch({ trace_ids: [a.trace_id], queue: a.queue || 'q_refund', reason: '来自 AI 助手' });
                          toast(enqueueFeedback(r) + '，可在 AI 可观测 → 标注队列复核');
                        } catch (e) { toast('加入失败：' + String((e as Error).message ?? e)); }
                        return;
                      }
                      if (a.to) { nav(a.to); setOpen(false); return; }
                      if (a.query != null) {
                        nav({ pathname: '/' + (ctx.route || ''), search: '?query=' + encodeURIComponent(a.query) });
                        setOpen(false);
                      }
                    }}>{a.label}<span aria-hidden>→</span></button>
                  ))}
                </div>
              </div>
            )}

            {(msgs[msgs.length - 1]?.followups ?? []).length > 0 && (
              <div className="cp2-sec">
                <span className="cp2-sec-t">接着问</span>
                <div className="cp2-actions">
                  {(msgs[msgs.length - 1]?.followups ?? []).map(f => (
                    <button key={f} className="cp2-action" onClick={() => send(f)}>{f}</button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="cp2-foot">
            <textarea className="cp2-input" rows={1} value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
              placeholder={status?.enabled ? '问点什么…（Enter 发送，Shift+Enter 换行）' : '问点什么…（未接模型时走离线分析）'} />
            {busy
              ? <button className="btn cp2-send" onClick={() => { esRef.current?.close(); setBusy(false); }}>停止</button>
              : <button className="btn btn-primary cp2-send" disabled={!input.trim()} title={input.trim() ? '发送（Enter）' : '先输入问题'}
                  onClick={() => send()}>发送</button>}
          </div>
          <div className="cp2-hint">
            {status?.enabled
              ? `会带上当前页面上下文（${pageMeta.title}${ctx.filter ? ' · ' + ctx.filter : ''}）`
              : '离线分析：结论由规则读后端数据得出，接入模型后可自由提问'}
          </div>
        </aside>
        </>
      )}
    </>
  );
}
