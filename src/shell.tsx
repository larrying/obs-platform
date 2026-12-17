import { useCallback, useEffect, useRef, useState } from 'react';
import { agentApi } from './data/agentApi';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { CommandPalette, Modal, type Cmd } from './ui';
import Copilot from './components/Copilot';
import { setTheme, TimeRange, useTheme } from './ui';
import { IcChevron, IcCommand, IcGear, IcGrid, IcHelp, IcLayers, IcMoon, IcSearch, IcSun } from './icons';
import { refreshNow, setAutoRefresh, useAutoRefreshSetting, useGlobalWin } from './hooks';
import { currentEnv, currentNamespace, setCurrentEnv, setCurrentNamespace } from './data/agentApi';
import { useNamespaceRegistry } from './data/namespaces';

// 左栏两级：L1 = 可折叠分组（带图标与计数），L2 = 分组内的页面。
// 只有当前路由所在组默认展开，其余收起 —— 30+ 项全平铺时看不出层级。
// hash 路由下查询串在 location.hash 里；用 location.search 会永远拿到空串，
// 结果就是“点了 LLM 应用，展开的却是 APM”。
const hashQuery = () => new URLSearchParams(location.hash.split('?')[1] ?? '');

const GROUPS: { title: string; icon: 'grid' | 'layers' | 'search' | 'gear'; items: [string, string, string?][] }[] = [
  { title: '概览', icon: 'grid', items: [['/', '概览']] },
  { title: 'AI 可观测', icon: 'layers', items: [
    ['/llm/apps', 'LLM 应用'],
    ['/traces?filter=kind%3Allm', 'LLM 链路'],
    ['/sessions', '会话'],
    ['/quality?tab=evals', '评估'],
    ['/score-analytics', '评分分析'],
    ['/score-configs', '评分维度'],
    // Prompt 版本与数据集/实验共用一张 quality 页，侧栏只保留一个入口；
    // 老的 ?tab=experiments 仍可直达（见下方 qualityEntryMatch）。
    ['/quality?tab=prompts', 'Prompt 与实验'],
    ['/llm/playground', 'Playground'],
    ['/annotations', '标注队列'],
    // 语义三件套必须相邻：属性归一到字段 → 关键词归类（含 PII 脱敏）→ 看聚类结果
  ] },
  { title: 'APM', icon: 'layers', items: [
    // 「服务」= 全部服务（页内可切 LLM/普通）；LLM 专属视图在 AI 可观测下
    ['/apps', '服务'],
    ['/traces', '链路'],
    ['/traces/funnel', '漏斗'],
    ['/topology', '服务地图'],
    ['/problems', '异常'],
  ] },
  { title: '日志', icon: 'search', items: [['/logs', '日志']] },
  // 指标 = 查询工具；基础设施 = 资源清单（Datadog 也是两条独立 L1，
  // 用"和"把两者拼在一条会让用户说不清这个分组是干嘛的）
  { title: '指标', icon: 'search', items: [['/metrics', '指标']] },
  { title: '基础设施', icon: 'layers', items: [
    ['/hosts', '主机'],
    ['/containers', '容器'],
    ['/databases', '数据库'],
    ['/middleware', '中间件'],
  ] },
  { title: '告警', icon: 'gear', items: [
    ['/alerts', '告警规则'],
    ['/monitors', '评估计划'],
    ['/slo', 'SLO'],
    ['/alerts?tab=channels', '告警投递'],
    ['/events', '事件'],
  ] },
  // 平台：6 个独立页面，一页一件事（原来 7 个 tab 被 6 个菜单项切碎）
  { title: '平台', icon: 'gear', items: [
    ['/datasources', '接入与数据源'],
    ['/llm/onboarding', 'AI 接入指南'],
    ['/cost', '成本与用量'],
    ['/platform/storage', '存储与保留'],
    ['/platform/access', '访问与审计'],
    ['/models', '模型定义'],
    ['/settings/ai', 'AI 模型设置'],
  ] },
];

// 详情页要归属到对应分组（否则 /trace/:id、/problems/:id 打开时整栏都是收起的）
// 详情页归到哪个 L1：/apps/:name 既可能是 LLM 应用也可能是普通应用，
// 由跳转时带上的 ?type= 决定；否则点开 cs-agent 会被硬塞进 APM。
function detailGroupFor(path: string, q: URLSearchParams): string {
  if (/^\/apps\//.test(path)) return q.get('type') === 'llm' ? 'AI 可观测' : 'APM';
  // 链路详情既可能来自 APM 也可能来自 AI 可观测：由跳转方带上的 ?type= 决定，
  // 否则从“LLM 应用 → 链路”打开时会错误地高亮 APM。
  if (/^\/trace\//.test(path)) return q.get('type') === 'llm' ? 'AI 可观测' : 'APM';
  if (/^\/problems\//.test(path)) return 'APM';
  if (/^\/sessions\//.test(path) || /^\/experiments\//.test(path)) return 'AI 可观测';
  if (/^\/alerts\//.test(path)) return '告警';
  if (/^\/containers\//.test(path) || /^\/hosts\//.test(path)) return '基础设施';
  return '';
}

// 同一路由的第二个入口（main.tsx 里并存两个 path），面包屑不能因为走了别名就消失
const PATH_ALIAS: Record<string, string> = { '/overview': '/', '/metric': '/metrics' };

// 当前路由命中的侧栏项：面包屑与「当前分组高亮」共用同一条判定，
// 否则会出现「左栏高亮服务、面包屑写着 LLM 应用」这种自相矛盾。
// 同一组里多个入口互为前缀时，取路径最长的那一条。
// quality 页的三个 tab 与侧栏两个入口不是一一对应：
//   评估 = evals + scores（评分记录是评估页内的二级 tab）
//   Prompt 与实验 = prompts + experiments（同一个二级 seg，见 quality.tsx）
// 所以不能只按 URL 参数严格相等判断，否则 ?tab=scores / 无 tab / ?tab=experiments
// 都会掉到无高亮、面包屑 fallback。
function qualityEntryMatch(to: string, q: URLSearchParams): boolean {
  const tab = q.get('tab') || 'evals';
  if (to === '/quality?tab=evals') return tab === 'evals' || tab === 'scores';
  if (to === '/quality?tab=prompts') return tab === 'prompts' || tab === 'experiments';
  return false;
}

// 详情页不在 GROUPS 的 path 前缀里，但必须归属到某个菜单项，否则侧栏整栏没有 on、
// 面包屑只能走 fallback（/apps/:name?type=llm、/trace/:id、/experiments/:id 都属于这类）。
function detailNavEntry(path: string, q: URLSearchParams): { groupTitle: string; to: string; path: string } | null {
  if (/^\/apps\//.test(path)) {
    const llm = q.get('type') === 'llm';
    return llm
      ? { groupTitle: 'AI 可观测', to: '/llm/apps', path: '/llm/apps' }
      : { groupTitle: 'APM', to: '/apps', path: '/apps' };
  }
  if (/^\/trace\//.test(path)) {
    const llm = q.get('type') === 'llm';
    return llm
      ? { groupTitle: 'AI 可观测', to: '/traces?filter=kind%3Allm', path: '/traces' }
      : { groupTitle: 'APM', to: '/traces', path: '/traces' };
  }
  if (/^\/experiments\//.test(path)) {
    return { groupTitle: 'AI 可观测', to: '/quality?tab=prompts', path: '/quality' };
  }
  return null;
}

function findNavHit(path: string, q: URLSearchParams): { group: (typeof GROUPS)[number]; label: string; to: string; path: string } | null {
  path = PATH_ALIAS[path] ?? path;
  const detail = detailNavEntry(path, q);
  if (detail) {
    const group = GROUPS.find(g => g.title === detail.groupTitle);
    const item = group?.items.find(([to]) => to === detail.to);
    if (group && item) return { group, label: item[1], to: item[0], path: detail.path };
  }
  let best: { group: (typeof GROUPS)[number]; label: string; to: string; path: string } | null = null;
  for (const g of GROUPS) {
    for (const [to, label] of g.items) {
      const [p, qs] = to.split('?');
      const path0 = p || '/';
      const pathHit = path0 === '/' ? path === '/' : path === path0 || path.startsWith(path0 + '/');
      if (!pathHit) continue;
      const want = new URLSearchParams(qs ?? '');
      let ok = qualityEntryMatch(to, q);
      if (!ok) {
        ok = true;
        for (const [k, v] of want.entries()) {
          const have = q.get(k) ?? '';
          // filter 用「包含」匹配：AI 区的 LLM 链路入口是 ?filter=kind:llm，
          // 从应用页下钻时 URL 会变成 ?filter=kind:llm app:xxx，严格相等就认不出来，
          // 面包屑会从「AI 可观测」掉到「APM」。
          if (k === 'filter') {
            const toks = v.split(/\s+/).filter(Boolean);
            if (!toks.every(t => have.includes(t))) ok = false;
          } else if (have !== v) {
            ok = false;
          }
        }
      }
      if (!ok) continue;
      // 不带参数的入口（如 /apps）也能命中它的子集：?type=standard 仍属「服务」，
      // 只有 ?type=llm 归 AI 可观测（那一条自己带参数，会先命中）。
      if ([...want.keys()].length === 0 && (q.get('tab') || (q.get('type') && q.get('type') !== 'standard'))) continue;
      if (!best || path0.length > best.path.length) best = { group: g, label, to, path: path0 };
    }
  }
  return best;
}

// g 前缀跳转：按 g 后 800ms 内按一个字母（对齐 SigNoz/Linear 的 g 系列）。
// 只收录规格里约定的五个目的地，多收一个都要同时出现在帮助浮层里。
const G_JUMP: Record<string, string> = { l: '/logs', t: '/traces', m: '/metrics', h: '/hosts', a: '/apps' };

// 详情页没有侧栏项，但面包屑第二段仍要说出“这是哪一页”，不能写成裸 id。
function detailCrumbLabel(path: string, group: string): string {
  const llm = group === 'AI 可观测';
  if (/^\/apps\//.test(path)) return llm ? 'LLM 应用详情' : '服务详情';
  if (/^\/trace\//.test(path)) return llm ? 'LLM 链路详情' : '链路详情';
  if (/^\/sessions\//.test(path)) return '会话详情';
  if (/^\/problems\/compare/.test(path)) return '异常对比';
  if (/^\/problems\//.test(path)) return '异常详情';
  if (/^\/alerts\//.test(path)) return '告警详情';
  if (/^\/experiments\//.test(path)) return '实验详情';
  if (/^\/hosts\//.test(path)) return '主机详情';
  if (/^\/containers\//.test(path)) return '容器详情';
  return '';
}

export default function Shell() {
  const theme = useTheme();
  const arOn = useAutoRefreshSetting();
  // 顶栏是时间范围的唯一真源（B+）：页面里只显示只读标签
  const [winTop, setWinTop] = useGlobalWin('6h');
  const loc = useLocation();
  // 全局「命名空间」作用域：写进 ?namespace=，页面按需消费（应用清单/链路查询/成本）
  const sp0 = new URLSearchParams(loc.search);
  const nsSel = sp0.get('namespace') ?? '';
  const { list: allNamespaces, loading: nsLoading } = useNamespaceRegistry();
  const [nsUnknown, setNsUnknown] = useState(false);
  const [envs, setEnvs] = useState<{ name: string; reachable: boolean; local: boolean; latency_ms: number }[]>([]);
  // 每次渲染都读 localStorage：另一个标签页切了环境后再点回来也能同步
  const curEnv = (() => { try { return localStorage.getItem('obs:env') || ''; } catch { return ''; } })();
  useEffect(() => {
    fetch('/api/v1/envs', { cache: 'no-store' })
      .then(r => r.json())
      .then(j => setEnvs(j.envs ?? []))
      .catch(() => {});
  }, []);
  useEffect(() => {
    let alive = true;
    // 选项来自命名空间注册表（id + 中文名）；默认选中量最大的命名空间，
    // 不允许“全部命名空间”，否则跨命名空间求和会算不准。
    // 落地页是 LLM 相关时按 kind:llm 计数选默认，避免选中“APM 量大但无 LLM 调用”的命名空间导致首屏空页。
    // 「LLM 落地页」也包括合并后的统一链路页：/#/traces?filter=kind:llm（LLM 链路入口）。
    // 否则切环境后会按「总链路数」挑命名空间，挑中一个没有 LLM 调用的命名空间 → 首屏 0 条。
    const h = location.hash || '';
    const llmLand = /^#\/(llm|sessions|cost)/.test(h) ||
      (/^#\/traces/.test(h) && /kind(%3A|:)\s*llm/i.test(decodeURIComponent(h).replace(/%3A/gi, ':')));
    const llmQ = llmLand ? '&query=kind:llm' : '';
    const envQ = currentEnv() ? `&env=${encodeURIComponent(currentEnv())}` : '';
    fetch(`/api/v1/facets?from=24h&scope=trace&raw=1&fields=namespace${llmQ}${envQ}`, { cache: 'no-store' })
      .then(r => r.json())
      .then(j => {
        if (!alive) return;
        const g = (j.facets ?? []).find((f: { field: string }) => f.field === 'namespace');
        // 必须按计数降序：facets 返回的顺序不是稳定的，直接取 items[0] 可能选中
        // 一个 0 条的命名空间（切到 test 环境后实测首屏 0 条）。
        const items = ((g?.items ?? []) as { value: string; count: number }[])
          .slice().sort((a, b) => b.count - a.count);
        setNsUnknown(items.some(i => i.value === '-' || i.value === ''));
        // 命名空间作用域的真源顺序：URL 的 ?namespace= → localStorage 的当前命名空间 → 第一个命名空间。
        // 顶栏 select 与页面查询读的是同一个顺序，所以不会"顶栏 A、数据全量"。
        //
        // 首次访问（两边都没有）时，把第一个命名空间**写进 localStorage** 并 reload 一次：
        // 只写不刷的话，页面首帧已经按"全量"查过了，之后不会自己重取（实测 20 行 vs 8 行）。
        if (!sp0.get('namespace') && !currentNamespace() && items.length) {
          setCurrentNamespace(items[0].value);
          location.reload();
          return;
        }
      }).catch(() => {});
    return () => { alive = false; };
  }, []);
  // 恢复切换命名空间前的滚动位置（配合上面的 reload 遮罩）
  useEffect(() => {
    try {
      const y = sessionStorage.getItem('obs:restoreScroll');
      if (y != null) {
        sessionStorage.removeItem('obs:restoreScroll');
        requestAnimationFrame(() => window.scrollTo(0, Number(y) || 0));
      }
    } catch { /* ignore */ }
  }, []);
  const setNs = (v: string) => {
    if (v === nsSel) return;
    setCurrentNamespace(v);
    // 本项目是 hash 路由：查询串在 #/ 之后，不能写 location.search。
    const [hpath, hq] = (location.hash || '#/').split('?');
    const q = new URLSearchParams(hq || '');
    // 只改 namespace：?win= 与其它参数原样保留，否则切命名空间会偷偷把时间窗口拉回默认
    if (v) q.set('namespace', v); else q.delete('namespace');
    const next = `${hpath}${q.toString() ? '?' + q.toString() : ''}`;
    // 命名空间是“作用域”，换作用域等于换一次数据视图：整页重取。
    // U11：整页 reload 无法避免（data router 的 navigate 在 select onChange 下不生效，见 known-issues），
    // 但可以把“闪白”变成“有意的切换态”：先盖上遮罩（含命名空间名）+ 记住滚动位置，重载后恢复。
    history.replaceState(null, '', location.pathname + location.search + next);
    try { sessionStorage.setItem('obs:restoreScroll', String(window.scrollY || 0)); } catch { /* ignore */ }
    const label = allNamespaces.find(x => x.id === v)?.name || (v === '-' ? '未归属命名空间' : v);
    document.documentElement.setAttribute('data-switching', label);
    // 让浏览器先绘制一次遮罩，再跳转
    requestAnimationFrame(() => requestAnimationFrame(() => location.reload()));
  };
  const nav = useNavigate();
  const [cmdk, setCmdk] = useState(false);
  const [help, setHelp] = useState(false);
  // `r` 刷新：有 useAutoRefresh 订阅者的页面走 tick 增量（不丢选中/展开）；
  // 没订阅者的页面（日志/指标等自管取数）把路由整块重挂载一次，等价于重新进页取数。
  const [refreshKey, setRefreshKey] = useState(0);
  const refreshPage = useCallback(() => {
    if (!refreshNow()) setRefreshKey(k => k + 1);
  }, []);
  // 记住手动展开/收起的组合（默认只展开当前路由所在组）
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem('obs:navOpen') ?? '{}') as Record<string, boolean>; } catch { return {}; }
  });
  useEffect(() => {
    try { localStorage.setItem('obs:navOpen', JSON.stringify(openGroups)); } catch { /* ignore */ }
  }, [openGroups]);
  // 路由变化 → 展开目标组（用户手动的结果仍优先，因为只覆盖匹配到的那一组）
  useEffect(() => {
    const path = loc.pathname || '/';
    const query = hashQuery();
    const detail = detailGroupFor(path, query);
    const hit = GROUPS.find(g => (detail ? g.title === detail : g.items.some(([to]) => {
      const [p, qs] = to.split('?');
      const path0 = p || '/';
      const pathHit = path0 === '/' ? path === '/' : path === path0 || path.startsWith(path0 + '/');
      if (!pathHit) return false;
      const want = new URLSearchParams(qs ?? '');
      for (const [k, v] of want.entries()) if ((query.get(k) ?? '') !== v) return false;
      return [...want.keys()].length > 0 || (!query.get('tab') && !query.get('type'));
    })));
    // 只展开当前组：多项同时展开会把左栏顶出可视区（Datadog 也是这个行为）
    if (hit && hit.items.length > 1) setOpenGroups({ [hit.title]: true });
  }, [loc.pathname, loc.search]);
  // 角标：每 30s 拉一次“未恢复的问题 / 活跃告警”，让人不用挨页点也知道有事。
  const [badge, setBadge] = useState<{ problems: number; alerts: number }>({ problems: 0, alerts: 0 });
  useEffect(() => {
    let alive = true;
    const tick = () => {
      Promise.all([agentApi.problems('24h'), agentApi.alerts('24h')])
        .then(([p, a]) => {
          if (!alive) return;
          setBadge({
            problems: (p.problems ?? []).filter(x => x.status !== 'closed' && x.status !== 'resolved').length,
            alerts: (a.alerts ?? []).filter(x => x.status === 'open').length,
          });
        })
        .catch(() => {});
    };
    tick();
    const t = setInterval(tick, 30_000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const cmds: Cmd[] = [
    { group: '页面', label: '概览', hint: '/', run: () => nav('/') },
    { group: '页面', label: 'LLM 链路', hint: '/llm/traces', run: () => nav('/llm/traces') },
    { group: '页面', label: '会话', hint: '/sessions', run: () => nav('/sessions') },

    { group: '页面', label: '评估', hint: '/quality?tab=evals', run: () => nav('/quality?tab=evals') },
    { group: '页面', label: 'Prompt 与实验', hint: '/quality?tab=prompts', run: () => nav('/quality?tab=prompts') },
    { group: '页面', label: 'Playground 试跑', hint: '/llm/playground', run: () => nav('/llm/playground') },
    { group: '页面', label: '标注队列', hint: '/annotations', run: () => nav('/annotations') },
    { group: '页面', label: '成本与用量', hint: '/cost', run: () => nav('/cost') },
    { group: '页面', label: '链路', hint: '/traces', run: () => nav('/traces') },
    { group: '页面', label: '服务', hint: '/apps', run: () => nav('/apps') },
    { group: '页面', label: '漏斗', hint: '/traces/funnel', run: () => nav('/traces/funnel') },
    { group: '页面', label: '服务地图', hint: '/topology', run: () => nav('/topology') },
    { group: '页面', label: '错误追踪', hint: '/problems', run: () => nav('/problems') },
    { group: '页面', label: '日志探索', hint: '/logs', run: () => nav('/logs') },
    { group: '页面', label: '指标探索', hint: '/metrics', run: () => nav('/metrics') },
    { group: '页面', label: '主机', hint: '/hosts', run: () => nav('/hosts') },
    { group: '页面', label: '容器', hint: '/containers', run: () => nav('/containers') },
    { group: '页面', label: '监控器', hint: '/alerts', run: () => nav('/alerts') },
    { group: '页面', label: '评估计划', hint: '/monitors', run: () => nav('/monitors') },
    { group: '页面', label: '事件', hint: '/events', run: () => nav('/events') },
    { group: '页面', label: 'SLO', hint: '/slo', run: () => nav('/slo') },
    { group: '页面', label: '数据源', hint: '/datasources', run: () => nav('/datasources') },
    { group: '页面', label: 'AI 接入指南', hint: '/llm/onboarding', run: () => nav('/llm/onboarding') },

    { group: '页面', label: 'AI 模型设置', hint: '/settings/ai', run: () => nav('/settings/ai') },
    { group: '页面', label: '平台', hint: '/platform', run: () => nav('/platform') },
  ];

  // ---------- 全局快捷键（壳层是唯一入口） ----------
  // 约定：除了 ⌘K，其余快捷键在输入框/下拉里都不生效 —— 用户正在打字时按键就是文本。
  // 页面自带的键（列表 j/k/x/a/↵、日志与链路页自己的 / ）不在这里实现，本层只做全局部分。
  const gUntil = useRef(0);
  useEffect(() => {
    const inField = (t: EventTarget | null) =>
      t instanceof HTMLElement && !!t.closest('input,textarea,select,[contenteditable="true"]');
    // 浮层（命令面板/帮助/抽屉）开着时把按键让给浮层，不抢它背后的焦点
    const overlayOpen = () => !!document.querySelector('.cmdk-mask, .drawer, [aria-modal="true"]');
    // 页面搜索框的约定：内容区里 placeholder 带「搜索」的可见输入框
    const searchBox = () => {
      const all = Array.from(document.querySelectorAll<HTMLInputElement>('.content input[placeholder*="搜索"]'));
      return all.find(el => !el.disabled && !el.readOnly && el.offsetParent !== null) ?? null;
    };
    const onKey = (e: KeyboardEvent) => {
      // ⌘K 是唯一例外：它把人“带出”输入框，所以输入时也要能开
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); setCmdk(v => !v); return; }
      if (e.metaKey || e.ctrlKey || e.altKey) return; // 组合键（含 ⌘R）留给浏览器
      if (inField(e.target)) return;
      if (e.key === 'Escape') {
        // 页面自己的 Esc（取消选择/关抽屉）由页面处理；壳层只关自己开的浮层
        if (cmdk) { e.preventDefault(); setCmdk(false); }
        else if (help) { e.preventDefault(); setHelp(false); }
        return;
      }
      // ? 在浮层关着时开帮助；帮助自己开着时再按一次就是关掉它
      if (e.key === '?') {
        if (!help && overlayOpen()) return;
        e.preventDefault(); setHelp(v => !v); return;
      }
      if (overlayOpen()) return;
      // g 前缀先消费下一键：g 之后 800ms 内的一个字母就是目的地
      if (gUntil.current && Date.now() < gUntil.current) {
        gUntil.current = 0;
        const to = G_JUMP[e.key.toLowerCase()];
        if (to) { e.preventDefault(); nav(to); }
        return;
      }
      if (e.key === '/') {
        if (!searchBox()) return; // 本页没有搜索框：不拦（Firefox 的 / 是快速查找）
        e.preventDefault();
        // 链路/日志页自己也绑了 /：让它们的处理器先跑，已经有焦点就不抢
        window.setTimeout(() => {
          const ae = document.activeElement;
          if (ae instanceof HTMLElement && ae.closest('input,textarea,select')) return;
          searchBox()?.focus();
        }, 0);
        return;
      }
      if (e.key.toLowerCase() === 'r') { refreshPage(); return; }
      if (e.key.toLowerCase() === 'g') gUntil.current = Date.now() + 800;
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cmdk, help, nav, refreshPage]);
  // 当前命中的导航项（用于面包屑 + 滚动定位 + 判断是否存在“当前分组”）
  const activeHit = findNavHit(loc.pathname || '/', hashQuery());
  const activeTo = activeHit?.to ?? '';

  // 面包屑：组 / 页（例：APM / 服务、基础设施 / 主机），内容全部来自 GROUPS + 当前 path。
  // 一级可点（回分组首页）；第二段是当前页（不可点）。
  const crumbs: { label: string; to?: string }[] = (() => {
    const path = loc.pathname || '/';
    const q = hashQuery();
    const groupHome = (g: (typeof GROUPS)[number]) => g.items[0][0];
    if (activeHit) {
      const { group, label, path: itemPath } = activeHit;
      // 单页分组（概览/指标）：组名与页名相同，不重复写两遍
      if (group.items.length === 1 && group.items[0][1] === group.title) return [{ label: group.title }];
      // 比导航项更深（/apps/:name、/trace/:id）→ 详情页：第二段用详情名而非父页名
      const deeper = path !== itemPath;
      if (deeper) {
        const detail = detailCrumbLabel(path, group.title);
        return [{ label: group.title, to: groupHome(group) }, { label: detail || label }];
      }
      return [{ label: group.title, to: groupHome(group) }, { label }];
    }
    // 侧栏里没有的路径：分组由 detailGroupFor 判定，页名由 detailCrumbLabel 给出；
    // 两者任一缺失就不显面包屑，不猜。
    // 先补一类漏洞：一个 path 多个 tab 入口的页（/quality）URL 没带 tab 时，按组内第一条。
    const tabOnly = GROUPS
      .flatMap(g => g.items.filter(([to]) => (to.split('?')[0] || '/') === path).map(([, label]) => ({ g, label })))[0];
    if (tabOnly) return [{ label: tabOnly.g.title, to: groupHome(tabOnly.g) }, { label: tabOnly.label }];
    const groupTitle = detailGroupFor(path, q);
    const group = GROUPS.find(g => g.title === groupTitle);
    const label = detailCrumbLabel(path, groupTitle);
    if (!group || !label) return [];
    return [{ label: group.title, to: groupHome(group) }, { label }];
  })();

  // 路由变化后把当前项滚进可视区：左栏滚动位置停留会让“当前分组”跑到屏幕外
  useEffect(() => {
    const el = document.querySelector('.rail-item.on') ?? document.querySelector('.rail-group.active .rail-l1');
    el?.scrollIntoView({ block: 'nearest' });
  }, [loc.pathname, loc.search]);

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand" title={`build ${typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'dev'}`}><i />Obs Platform</div>
        {/* 面包屑：位置固定（品牌后），回答“我现在在哪” —— 侧栏收起/滚动时也还在
            样式内联，因为全局样式表不属于本车道（见 R9 文件所有权） */}
        <nav aria-label="面包屑"
          style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, overflow: 'hidden',
            whiteSpace: 'nowrap', fontSize: 12, color: 'var(--t3)', marginRight: 8 }}>
          {crumbs.map((c, i) => (
            <span key={c.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              {i > 0 && <span aria-hidden="true" style={{ color: 'var(--t3)' }}>/</span>}
              {c.to
                ? <Link to={c.to} title={`回到${c.label}分组首页`} style={{ color: 'var(--t3)' }}>{c.label}</Link>
                : <span aria-current="page" style={{ color: 'var(--t1)' }}>{c.label}</span>}
            </span>
          ))}
        </nav>
        <div className="topbar-right">
          {/* 环境选择器常驻：单环境时禁用并说明如何配置，避免“入口去哪了” */}
          <label className="winpick" title="全局时间范围（所有页面共用）">
            <TimeRange value={winTop} onChange={setWinTop} editable />
          </label>
          <label className={'envpick' + (envs.length > 1 ? '' : ' single')}
            title={envs.length > 1
              ? '切换数据源：每个环境是独立实例，数据互不可见'
              : '当前只有一个环境。用 OBS_ENVS 配置 dev/test/prod 的实例地址后即可切换（见 docs/operations.md）'}>
            <span>环境</span>
            <select value={curEnv || (envs.find(e => e.local)?.name ?? '')}
              disabled={envs.length <= 1}
              onChange={e => {
                setCurrentEnv(e.target.value);
                // 换环境后原来的命名空间作用域可能在新环境不存在（id 是按名字派生的），
                // 直接清掉，让新环境自动选到自己的命名空间 —— 避免“切过去一片空白”。
                try { localStorage.removeItem('obs:namespace'); } catch { /* ignore */ }
                // URL 里也要去掉 namespace，否则页面会拿旧环境的命名空间 id 去查新环境（空列表）
                const [hp, hq] = (location.hash || '#/').split('?');
                const q = new URLSearchParams(hq || '');
                q.delete('namespace');
                const nh = `${hp}${q.toString() ? '?' + q.toString() : ''}`;
                history.replaceState(null, '', location.pathname + location.search + nh);
                location.reload();
              }}>
              {envs.length === 0 && <option value="">未配置</option>}
              {envs.map(e => (
                <option key={e.name} value={e.name} disabled={!e.reachable}>
                  {(e as { label?: string }).label || e.name}{e.reachable ? '' : '（不可达）'}
                </option>
              ))}
            </select>
          </label>
          <label className="nspick" title="命名空间作用域（来自 service.namespace / obs.namespace）">
            <span>命名空间</span>
            <select
              value={allNamespaces.length
                ? (nsSel || currentNamespace() || allNamespaces[0].id)
                : (nsLoading ? (nsSel || currentNamespace() || '') : '')}
              onChange={e => setNs(e.target.value)} data-testid="namespace-pick">
              {/* 命名空间是强制单选（跨命名空间求和会算不准，见 docs/product/design-system.md）。
                  默认选中第一个命名空间，并在初始化时把它写进 URL，避免"顶栏显示 A、页面查全量"。 */}
              {nsLoading && !allNamespaces.length && <option value={nsSel || currentNamespace() || ''}>加载中…</option>}
              {!nsLoading && !allNamespaces.length && <option value="">默认命名空间</option>}
              {allNamespaces.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
              {allNamespaces.length > 0 && nsUnknown && <option value="-">未归属命名空间</option>}
              {/* URL 里的未知 id：显示「未知命名空间」而不是裸 id，避免误当成合法选项 */}
              {allNamespaces.length > 0 && nsSel && nsSel !== '-' && !allNamespaces.some(x => x.id === nsSel) && <option value={nsSel}>未知命名空间（{nsSel}）</option>}
            </select>
          </label>
          <span className="topbar-sep" aria-hidden="true" />
          <button className="btn btn-ghost ar-toggle" aria-pressed={arOn} onClick={() => setAutoRefresh(!arOn)}
            title={arOn ? '自动刷新：开（后台标签页/弹窗/输入时不会刷）' : '自动刷新：已关闭'}>
            <i className={'dot' + (arOn ? ' on' : '')} />自动刷新
          </button>
          <button className="btn btn-ghost theme-toggle" title={theme === 'dark' ? '切到浅色主题' : '切到深色主题'}
            aria-label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
            {theme === 'dark' ? <IcSun size={14} /> : <IcMoon size={14} />}
          </button>
          <span className="topbar-sep" aria-hidden="true" />
          <Copilot />
          <button className="btn btn-ghost" onClick={() => setCmdk(true)} title="命令面板（⌘K / Ctrl+K）" aria-label="命令面板">
            <IcCommand size={13} />
          </button>
          <button className="btn btn-ghost" onClick={() => setHelp(true)} title="快捷键与帮助" aria-label="帮助">
            <IcHelp size={14} />
          </button>
          <span className="topbar-user" title="当前用户">admin</span>
        </div>
      </header>
      <div className="body">
        <aside className="rail">
          {GROUPS.map(g => {
            const single = g.items.length === 1;
            // 必须用 react-router 的 location（hash 路由下 window.location.pathname 恒为 '/'）
            const routePath = loc.pathname || '/';
            const query = hashQuery();
            const detailGroup = detailGroupFor(routePath, query);
            const activeGroup = detailGroup ? detailGroup === g.title : g.items.some(([to]) => to === activeTo);
            void routePath; void query;
            // 手动展开要允许（否则点不开别的分组），但切换路由时由 effect 收敛到“只有当前分组”
            // 三态：用户手动开/关优先；没手动过时才按“当前组展开”
            const open = single || (openGroups[g.title] !== undefined ? openGroups[g.title] : activeGroup);
            const Icon = g.icon === 'grid' ? IcGrid : g.icon === 'search' ? IcSearch : g.icon === 'gear' ? IcGear : IcLayers;
            return (
              <div className={'rail-group' + (activeGroup ? ' active' : '') + (open ? ' open' : '')} key={g.title}>
                {single ? (
                  <NavLink to={g.items[0][0]} end={g.items[0][0] === '/'} className="rail-l1 as-link">
                    <Icon size={14} /><span className="rail-l1-label">{g.title}</span>
                  </NavLink>
                ) : (
                  <button className="rail-l1" aria-expanded={open}
                    onClick={() => setOpenGroups(o => ({ ...o, [g.title]: !open }))}>
                    <Icon size={14} />
                    <span className="rail-l1-label">{g.title}</span>
                    {/* 分组收起时，未处理数量要挂在 L1 上，否则角标会跟着二级项一起消失 */}
                    {g.items.some(([to]) => to === '/problems') && badge.problems > 0 && <span className="rail-badge">{badge.problems}</span>}
                    {g.items.some(([to]) => to === '/alerts') && badge.alerts > 0 && <span className="rail-badge bad">{badge.alerts}</span>}
                    <span className="rail-l1-count">{g.items.length}</span>
                    <IcChevron size={12} className={'rail-chev' + (open ? ' open' : '')} />
                  </button>
                )}
                {!single && open && (
                  <div className="rail-l2">
                    {g.items.map(([to, label, soon]) => (
                      // /traces 必须用 end：不加的话 /traces/funnel（漏斗）也算「前缀匹配」，
                      // 点漏斗会同时把「链路」点亮。查询参数不影响 pathname，所以 ?filter= 仍然高亮。
                      <NavLink key={to} to={to} end={to === '/' || to === '/traces'}
                        className={({ isActive }) => {
                          if (!isActive) {
                            const detail = detailNavEntry(loc.pathname || '/', hashQuery());
                            return detail?.to === to ? 'rail-item on' : 'rail-item';
                          }
                          // 同一 path 的多个入口（评估/Prompt、LLM 应用/普通应用、成本/存储）
                          // 要比较查询参数，否则会同时高亮
                          const want = new URLSearchParams(to.split('?')[1] ?? '');
                          const have = new URLSearchParams(location.hash.split('?')[1] ?? '');
                          if (qualityEntryMatch(to, have)) return 'rail-item on';
                          for (const [k, v] of want.entries()) {
                            if ((have.get(k) ?? '') !== v) return 'rail-item';
                          }
                          // 目标链接没带参数（如 /apps 全部）时，只有当前也没有对应参数才算命中
                          // 与 activeTo 一致：?type=standard 属于「服务」这个入口
                          if ([...want.keys()].length === 0 && (have.get('tab') || (have.get('type') && have.get('type') !== 'standard'))) return 'rail-item';
                          return 'rail-item on';
                        }}>
                        <span>{label}</span>
                        {to === '/problems' && badge.problems > 0 && <span className="rail-badge">{badge.problems}</span>}
                        {to === '/alerts' && badge.alerts > 0 && <span className="rail-badge bad">{badge.alerts}</span>}
                        {soon && <span className="soon">{soon}</span>}
                      </NavLink>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </aside>
        <main className="content"><Outlet key={refreshKey} /></main>
      </div>
      {cmdk && <CommandPalette cmds={cmds} onClose={() => setCmdk(false)} />}
      {help && (
        <Modal title="键盘快捷键" onClose={() => setHelp(false)}>
          {/* 全局键一律在壳层实现（见上面的 keydown effect）；列表键是页面实现的。
              “输入框内不生效”是硬规则 —— 除了 ⌘K，它把人带出输入框。 */}
          <dl className="kv" style={{ padding: 0 }}>
            <dt>⌘K / Ctrl+K</dt><dd>命令面板（页面跳转与搜索）—— 输入框内也生效</dd>
            <dt>/</dt><dd>聚焦当前页搜索框（本页没有搜索框时不拦）</dd>
            <dt>r</dt><dd>刷新当前页数据（等同自动刷新一次）</dd>
            <dt>g 然后 l / t / m / h / a</dt><dd>跳转：l 日志 · t 链路 · m 指标 · h 主机 · a 服务（g 后 800ms 内按字母）</dd>
            <dt>?</dt><dd>打开/关闭本帮助</dd>
            <dt>Esc</dt><dd>关闭面板 / 弹窗，页面上则取消选择</dd>
            <dt>j / k · ↑ / ↓</dt><dd>链路列表：上下移动当前行</dd>
            <dt>x</dt><dd>链路列表：选中/取消当前行</dd>
            <dt>a</dt><dd>链路列表：全选当前页</dd>
            <dt>Enter</dt><dd>链路列表：打开当前行详情</dd>
            <dt>build</dt><dd className="mono">{typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'dev'}</dd>
          </dl>
        </Modal>
      )}
    </div>
  );
}
