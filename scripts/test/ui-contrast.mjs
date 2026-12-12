// 「AI 可观测」页面的深色/浅色文本对比度量化（WCAG 2.x）。
//
// 产物不是「有没有 bug」，而是可逐行核对的比值表：页面 × 模式 × 采样点 → fg/bg + ratio。
// 口径：
//   · fg = 首个可见且带文字的元素的计算色 color；
//   · bg = 从该元素向上找到的第一个非 transparent 的 backgroundColor，若为半透明（rgba/color-mix）
//     就叠到页面底 --page 上（:root 的 --page，深色在 [data-theme="dark"] 里覆盖）；
//   · 对比度 = (L1 + 0.05) / (L2 + 0.05)，L 用 sRGB → linear 标准公式
//     （c/255 ≤ 0.03928 ? c/255/12.92 : ((c/255+0.055)/1.055)^2.4，系数 .2126/.7152/.0722）；
//   · 颜色串一律交给浏览器自己解析（画到 1×1 canvas 再读回像素），所以 rgb()/rgba()/
//     color(srgb …)/color-mix()/oklch() 都能落到同一个 sRGB 空间，不需要正则猜格式。
//
// 采样集按页面声明（下面的 PAGES 表）：每页只列它真实渲染的选择器，页面里没有的设计结构
// 直接不进采样集，也不再刷 not-found（旧版是每页固定 16 个选择器，9 页 × 2 模式里大半是噪声）。
//   · 全局集 body/.dim/.btn 每页都有，叠加到每页上；
//   · 数据相关但属于该页设计的结构（表格行里的 .pill、KPI 行）仍会声明：空数据时它们记 SKIP，
//     这是数据状态而不是布局缺陷，汇总里会给出每页「实采/声明」的条数；
//   · 抽屉/弹窗类只在打开时才存在，恒为 SKIP，本轮不再声明（它们的文字色要在打开态用例里量）；
//   · 标注队列（annotations）空态没有 .tbl（src/pages/annotations.tsx 的 Table 在
//     items.length > 0 分支里，Pill 也只在表格单元格里），所以这两项不声明。
//
// ECharts 图内文字：canvas 上读不到文字颜色，改为读图表实例的 option：
//   定位容器 → document.querySelectorAll('[_echarts_instance_]')（echarts.init 会把实例 id 写在容器属性上）
//   取实例   → window.echarts.getInstanceByDom(el)（若实例缺失则为 null）
//   取颜色   → inst.getOption() 的 option.xAxis/yAxis.axisLabel.color、legend.textStyle.color、
//              title.textStyle.color；只量化 option 里真写了颜色的通道
//   比色     → 与该图表所在容器的实际背景（向上找到的第一个非透明背景，Card 的 --surface）比
//   规模     → 每页只取前 2 个图表（超过 2 张的图重复度高，纯噪声）
//   门槛     → 图内文字按小字算（option 里 fontSize 默认 12，< 14 即小字），门槛 3.0
// 本仓库的 echarts 是 Vite 打包的 ES 模块，页面里通常**没有** window.echarts，所以备了降级路径：
//   1) SVG 渲染器：图内文字是真实 DOM（<svg text>），读 computed fill 比色（source=svg-text）；
//   2) canvas 渲染器：没有颜色可读 → 记 SKIP 并写明原因 echarts-global-missing，
//      不猜颜色、也不拿设计 token 冒充图表像素。
//   带图表的页每次采样多花一次文档重载（见 reload()）：option 里的颜色只在 React 渲染时取，
//   直接改 data-theme 不会让图重算，否则会拿上一个主题的 fg 配当前 bg（伪数据）。
//
// 阈值（WCAG AA）：
//   正文（font-size ≥ 14px）        目标 4.5:1
//   小字 / 次要文字（< 14px，或 .dim/.card-sub/.kpi-foot、图内文字）  目标 3.0:1（AA large）
//   判定：< 3.0 记 FAIL（exit 1）；正文 3.0–4.5 记 WARN（不达 AA 正文，但仍高于 AA large 下限，
//   留作待修项而不是直接红）；小字 ≥ 3.0 即 PASS。
//
// 用法：
//   node scripts/test/ui-contrast.mjs                        # 9 个页面 × 浅色 + 深色
//   MODE=dark node scripts/test/ui-contrast.mjs              # 只跑深色（THEME 是旧名，等价）
//   BASE=http://127.0.0.1:5273 MODE=light node scripts/test/ui-contrast.mjs
//   PAGES=score-analytics,annotations node scripts/test/ui-contrast.mjs   # 只跑这两页（all = 全部）
//   DRY=1 node scripts/test/ui-contrast.mjs                  # 干跑：不开浏览器，只验取色/判定/声明
// 退出码：存在 FAIL 或页面未能量化（导航/采样失败、超时、一条都没采到）→ 1，否则 0。单页超时 45s。
//
// 浏览器走仓库既有的 scripts/pwlib.mjs（Playwright MCP，headless），和其余 ui-*.mjs 一致，
// 不新增 npm 依赖。
import { start } from '../pwlib.mjs';

// ---------------- 配置（环境变量 > 位置参数 > 默认值） ----------------
const ENV = process.env;
const ARGV = process.argv.slice(2);

const BASE = (ENV.BASE || ARGV.find(a => /^https?:\/\//.test(a)) || 'http://127.0.0.1:18700').replace(/\/$/, '');
const MODE = String(ENV.MODE || ENV.THEME || 'both').toLowerCase();
if (!['light', 'dark', 'both'].includes(MODE)) {
  console.log(`MODE=${MODE} 无效（只接受 light|dark|both；THEME 是旧名，等价）`);
  process.exit(2);
}
const MODES = MODE === 'both' ? ['light', 'dark'] : [MODE];
const DRY = ENV.DRY === '1' || ENV.DRY === 'true' || ARGV.includes('--dry-run');

const PAGE_TIMEOUT_MS = 45_000;
const SETTLE_MS = 800; // 每次导航后固定等这么久（再叠加 network idle）
const BODY_TARGET = 4.5;
const SMALL_TARGET = 3.0;
const MAX_CHARTS_PER_PAGE = 2; // 每页只验前 2 张图：同一页的图共用一套 option，更多只是重复
const CHART_FONT_FALLBACK = 12; // option 没写 fontSize 时的实际默认字号（小字）

// ---------------- 选择器词表 ----------------
/** 名字进报告，sel 是页面里的真实选择器。.btn 排除 ghost，两者分开量化。 */
const SEL = {
  body: { name: 'body', sel: 'body' },
  dim: { name: '.dim', sel: '.dim' },
  btn: { name: '.btn', sel: '.btn:not(.btn-ghost)' },
  'btn-ghost': { name: '.btn-ghost', sel: '.btn-ghost' },
  'card-sub': { name: '.card-sub', sel: '.card-sub' },
  'kpi-label': { name: '.kpi-label', sel: '.kpi-label' },
  'kpi-foot': { name: '.kpi-foot', sel: '.kpi-foot' },
  'tbl-td': { name: '.tbl td', sel: '.tbl tbody td' },
  'tbl-th': { name: '.tbl th', sel: '.tbl thead th' },
  pill: { name: '.pill', sel: '.pill' },
  'seg-btn': { name: '.seg button', sel: '.seg button' },
  tab: { name: '.tab', sel: '.tab' },
};

/** 每页都存在的全局采样点（与页面无关，不进 PAGES 的声明集）。 */
const GLOBAL_SELS = ['body', 'dim', 'btn'];

/** 设计系统里明确定义为「次要文字」的类（字号 ≥ 14px 也按 3.0 门槛算）。 */
const SECONDARY = new Set(['.dim', '.card-sub', '.kpi-foot']);

/**
 * 页面采样集：sels 只列该页真实渲染的选择器（按页面组件逐个核对，见每条上面的注释）。
 * charts: true = 该页有 ECharts 图表，额外采前 MAX_CHARTS_PER_PAGE 张图的图内文字。
 */
const PAGES = [
  // Applications（/#/llm/apps）：5 张 KPI 卡 + 「应用清单」Card 里的 Table（表格行里有 .pill）；
  // 无 tab / seg / 图表，.btn 的「看全部应用」只出现在空态 action 里，靠全局集覆盖即可。
  { key: 'llm-apps', path: '/#/llm/apps', sels: ['kpi-label', 'kpi-foot', 'card-sub', 'pill', 'tbl-td', 'tbl-th'] },
  // Sessions：KPI 行（有数据才渲染）+ 「多轮会话」Table（表里的状态 Pill）+ 分页的 ghost 按钮。
  { key: 'sessions', path: '/#/sessions', sels: ['kpi-label', 'kpi-foot', 'card-sub', 'pill', 'tbl-td', 'tbl-th', 'btn-ghost'] },
  // Quality › 评估器：TabRow(.tab) + 评估器 KPI + 「评估器」Table + 通过率趋势（ECharts，有数据才画）。
  { key: 'quality-evals', path: '/#/quality?tab=evals', sels: ['tab', 'kpi-label', 'kpi-foot', 'card-sub', 'pill', 'tbl-td', 'tbl-th', 'btn-ghost'], charts: true },
  // 评分分析：分数分布（ScoreHistogram）/ 相关（EChart）两组图 + 明细表 + 混淆矩阵表（都是 .tbl）。
  // .pill 只在「已截断」时出现、按钮只在取消勾选评估器时出现 → 不声明，避免恒 SKIP。
  { key: 'score-analytics', path: '/#/score-analytics', sels: ['card-sub', 'tbl-td', 'tbl-th'], charts: true },
  // 评分维度：「维度定义」Card + ScoreConfigsTable（.tbl dense，空态只有 Empty）+ 刷新按钮。
  { key: 'score-configs', path: '/#/score-configs', sels: ['card-sub', 'btn-ghost', 'tbl-td', 'tbl-th'] },
  // Prompt 与实验 › Prompt 版本：TabRow + 二级 .seg 切换 + 两张表。
  { key: 'quality-prompts', path: '/#/quality?tab=prompts', sels: ['tab', 'seg-btn', 'card-sub', 'pill', 'tbl-td', 'tbl-th', 'btn-ghost'] },
  // Playground：模式切换 .seg + 6 张 Card（输出区有 .pill），无表格、无图表。
  { key: 'playground', path: '/#/llm/playground', sels: ['seg-btn', 'card-sub', 'pill', 'btn-ghost'] },
  // Prompt 与实验 › 实验与数据集：与 prompts 同一个二级 .seg，表格不同但类名一致。
  { key: 'quality-experiments', path: '/#/quality?tab=experiments', sels: ['tab', 'seg-btn', 'card-sub', 'pill', 'tbl-td', 'tbl-th', 'btn-ghost'] },
  // 标注队列：KPI 行 + 进度 Card + 状态分段器；空态没有 .tbl、也没有 .pill（见文件头）→ 不声明。
  { key: 'annotations', path: '/#/annotations', sels: ['kpi-label', 'kpi-foot', 'card-sub', 'seg-btn'] },
];

/** PAGES 里的 key 打错就是「静默少采」，启动时直接失败。 */
for (const p of PAGES) {
  for (const k of p.sels) {
    if (!SEL[k]) throw new Error(`PAGES[${p.key}] 声明了词表里没有的选择器键：${k}`);
  }
}

/** PAGES 的简写别名：命令行里写 apps 也能选中 /#/llm/apps（「LLM 应用」页）。 */
const PAGE_ALIAS = { apps: 'llm-apps' };

/** PAGES=apps,sessions → Set；空或 all → null（全部）。 */
function parsePageFilter(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === 'all') return null;
  const want = s.split(',').map(x => PAGE_ALIAS[x.trim()] ?? x.trim()).filter(Boolean);
  const bad = want.filter(k => !PAGES.some(p => p.key === k));
  if (bad.length) {
    console.log(`PAGES=${raw} 里有未知页面：${bad.join(', ')}\n可用：${PAGES.map(p => p.key).join(', ')}（或 all；apps = llm-apps）`);
    process.exit(2);
  }
  return new Set(want);
}
const PAGE_FILTER = parsePageFilter(ENV.PAGES);
const pages = PAGES.filter(p => !PAGE_FILTER || PAGE_FILTER.has(p.key));

/** 该页实际要采的选择器（全局集 + 声明集，顺序稳定）。 */
const selectorsOf = page => [...new Set([...GLOBAL_SELS, ...page.sels])].map(k => SEL[k]);

// ---------------- 可复用逻辑（同一份代码既注入页面，也给 DRY 干跑用） ----------------

/**
 * sRGB 颜色数学：linear / luminance / alpha 合成 / 对比度。
 * 以函数形式存在是为了「注入页面」与「Node 内干跑」共用同一份实现（改公式不会两边漂）。
 * 只依赖入参，不能引用模块作用域的任何东西。
 */
function colorLib() {
  function lin(c) {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  }
  function lum(c) {
    return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
  }
  /** top 盖在 base 上（alpha 合成）。 */
  function over(top, base) {
    const a = top[3];
    return [top[0] * a + base[0] * (1 - a), top[1] * a + base[1] * (1 - a), top[2] * a + base[2] * (1 - a), 1];
  }
  function contrast(a, b) {
    const l1 = lum(a);
    const l2 = lum(b);
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  }
  return { lin, lum, over, contrast };
}

/**
 * 从 ECharts option 里取「图内文字」通道的颜色。
 * 只取 option 里显式写了颜色的通道：没写 = 这一版没定制（走 echarts 默认），不产生行，
 * 免得每张图都刷一条 "color-unset"。
 * getOption() 会把 xAxis/yAxis/legend/title 归一成数组，这里两种形状都吃。
 */
function chartColorChannels(option) {
  const out = [];
  const list = v => (Array.isArray(v) ? v : v ? [v] : []);
  const push = (name, color, fontSize) => {
    if (typeof color !== 'string' || !color.trim()) return;
    out.push({ name: name, color: color.trim(), fontSize: typeof fontSize === 'number' ? fontSize : null });
  };
  const axis = (label, v) => {
    for (const ax of list(v)) {
      const lab = ax && ax.axisLabel;
      if (lab) {
        push(label, lab.color, lab.fontSize);
        return;
      }
    }
  };
  axis('xAxis.axisLabel', option && option.xAxis);
  axis('yAxis.axisLabel', option && option.yAxis);
  for (const lg of list(option && option.legend)) {
    if (lg && lg.textStyle) {
      push('legend.textStyle', lg.textStyle.color, lg.textStyle.fontSize);
      break;
    }
  }
  for (const t of list(option && option.title)) {
    if (t && t.textStyle) {
      push('title.textStyle', t.textStyle.color, t.textStyle.fontSize);
      break;
    }
  }
  return out;
}

/**
 * 页内采样：颜色解析/合成/对比度都在页内做完，只回传数字。
 * 每页的选择器集合不同，所以按页生成源码；图表部分见文件头「ECharts 图内文字」。
 */
function probeSource(page) {
  const cfg = { sel: selectorsOf(page), charts: page.charts ? MAX_CHARTS_PER_PAGE : 0 };
  return `(() => {
  const CFG = ${JSON.stringify(cfg)};
  const chartColorChannels = ${chartColorChannels.toString()};
  const { over, contrast } = (${colorLib.toString()})();
  const CHART_FONT_FALLBACK = ${CHART_FONT_FALLBACK};
  const cv = document.createElement('canvas');
  cv.width = cv.height = 1;
  const cx = cv.getContext('2d', { willReadFrequently: true });
  function rgba(v) {
    if (v == null) return null;
    const s = String(v).trim();
    if (!s) return null;
    if (s === 'transparent' || s === 'none') return [0, 0, 0, 0];
    if (!(window.CSS && CSS.supports && CSS.supports('color', s))) return null;
    cx.clearRect(0, 0, 1, 1);
    cx.fillStyle = s;
    cx.fillRect(0, 0, 1, 1);
    const d = cx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  }
  const root = document.documentElement;
  const rootCs = getComputedStyle(root);
  let pageBg = rgba(rootCs.backgroundColor);
  const token = rgba((rootCs.getPropertyValue('--page') || '').trim());
  if ((!pageBg || pageBg[3] < 0.999) && token) pageBg = token;
  if (!pageBg || pageBg[3] < 0.999) {
    const bodyBg = rgba(getComputedStyle(document.body).backgroundColor);
    pageBg = bodyBg && bodyBg[3] >= 0.999 ? bodyBg : [255, 255, 255, 1];
  }
  function bgOf(el) {
    let n = el;
    while (n && n.nodeType === 1) {
      const c = rgba(getComputedStyle(n).backgroundColor);
      if (c && c[3] > 0.001) return over(c, pageBg);
      n = n.parentElement;
    }
    return pageBg;
  }
  function shown(el) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    if (Number(cs.opacity) < 0.05) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  const round3 = c => [Math.round(c[0]), Math.round(c[1]), Math.round(c[2])];
  const textOf = el => (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 24);
  const rows = [];

  // ---- 1) CSS 选择器采样 ----
  for (const s of CFG.sel) {
    let pick = null, why = '';
    const all = document.querySelectorAll(s.sel);
    if (!all.length) why = 'not-found';
    for (const el of all) {
      if (!shown(el)) { why = why || 'not-visible'; continue; }
      if (!(el.innerText || '').trim()) { why = 'no-text'; continue; }
      pick = el;
      break;
    }
    if (!pick) { rows.push({ name: s.name, sel: s.sel, found: false, reason: why || 'not-found' }); continue; }
    const cs = getComputedStyle(pick);
    let fg = rgba(cs.color);
    if (!fg) { rows.push({ name: s.name, sel: s.sel, found: false, reason: 'unparsable-color ' + cs.color }); continue; }
    if (fg[3] < 0.05) { rows.push({ name: s.name, sel: s.sel, found: false, reason: 'transparent-text' }); continue; }
    const bg = bgOf(pick);
    if (fg[3] < 0.999) fg = over(fg, bg);
    rows.push({
      name: s.name,
      sel: s.sel,
      found: true,
      fg: round3(fg),
      bg: round3(bg),
      ratio: Math.round(contrast(fg, bg) * 100) / 100,
      fontSize: Math.round(parseFloat(cs.fontSize) * 10) / 10,
      text: textOf(pick),
    });
  }

  // ---- 2) ECharts 图内文字 ----
  // source: none（该页没声明图表 / 没找到容器）| instance（读到 option）| svg-text（SVG 渲染器降级）
  const chartInfo = { source: 'none', hosts: 0, channels: 0 };
  if (CFG.charts) {
    const ec = window.echarts;
    const canInstance = !!(ec && typeof ec.getInstanceByDom === 'function');
    const hosts = [];
    for (const el of document.querySelectorAll('[_echarts_instance_]')) {
      if (hosts.length >= CFG.charts) break;
      if (shown(el)) hosts.push(el);
    }
    chartInfo.hosts = hosts.length;
    if (!hosts.length) rows.push({ name: 'chart', found: false, reason: 'no-chart-host', chart: true });
    for (let i = 0; i < hosts.length; i++) {
      const host = hosts[i];
      const label = 'chart' + (i + 1);
      const bg = bgOf(host);
      let inst = null;
      if (canInstance) { try { inst = ec.getInstanceByDom(host); } catch (e) { inst = null; } }
      if (inst) {
        let option = null;
        try { option = inst.getOption(); } catch (e) { option = null; }
        const channels = option ? chartColorChannels(option) : [];
        chartInfo.source = 'instance';
        if (!option) { rows.push({ name: label, found: false, reason: 'option-unreadable', chart: true }); continue; }
        if (!channels.length) { rows.push({ name: label, found: false, reason: 'option-no-text-color', chart: true }); continue; }
        for (const ch of channels) {
          const name = label + ' ' + ch.name;
          let fg = rgba(ch.color);
          if (!fg) { rows.push({ name: name, found: false, reason: 'unparsable-color ' + ch.color, chart: true }); continue; }
          if (fg[3] < 0.05) { rows.push({ name: name, found: false, reason: 'transparent-text', chart: true }); continue; }
          if (fg[3] < 0.999) fg = over(fg, bg);
          chartInfo.channels += 1;
          rows.push({
            name: name,
            found: true,
            chart: true,
            fg: round3(fg),
            bg: round3(bg),
            ratio: Math.round(contrast(fg, bg) * 100) / 100,
            fontSize: ch.fontSize == null ? CHART_FONT_FALLBACK : ch.fontSize,
            text: ch.name + ' ' + ch.color,
          });
        }
        continue;
      }
      // 降级 1：SVG 渲染器的图内文字是真实 DOM（<svg text>），fill 是可继承属性，算出来的就是实际颜色
      const texts = [];
      for (const t of host.querySelectorAll('svg text')) {
        if (texts.length >= 2) break;
        if (shown(t) && textOf(t)) texts.push(t);
      }
      if (texts.length) {
        chartInfo.source = 'svg-text';
        for (let j = 0; j < texts.length; j++) {
          const t = texts[j];
          const cs = getComputedStyle(t);
          let fg = rgba(cs.fill) || rgba(cs.color);
          const name = label + ' svgText' + (j + 1);
          if (!fg) { rows.push({ name: name, found: false, reason: 'unparsable-color ' + cs.fill, chart: true }); continue; }
          if (fg[3] < 0.05) { rows.push({ name: name, found: false, reason: 'transparent-text', chart: true }); continue; }
          if (fg[3] < 0.999) fg = over(fg, bg);
          chartInfo.channels += 1;
          rows.push({
            name: name,
            found: true,
            chart: true,
            fg: round3(fg),
            bg: round3(bg),
            ratio: Math.round(contrast(fg, bg) * 100) / 100,
            fontSize: Math.round(parseFloat(cs.fontSize) * 10) / 10 || CHART_FONT_FALLBACK,
            text: textOf(t),
          });
        }
        continue;
      }
      // 降级 2：canvas 渲染器 + 没有 window.echarts → 读不到任何颜色，如实记 SKIP
      rows.push({ name: label, found: false, reason: canInstance ? 'chart-instance-empty' : 'echarts-global-missing', chart: true });
    }
  }

  return {
    theme: root.getAttribute('data-theme') || 'light',
    pageBg: round3(pageBg),
    rows: rows,
    chartInfo: chartInfo,
  };
})()`;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const hex = c => '#' + c.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

/** 正文 / 小字 / 次要文字 → PASS | WARN | FAIL。 */
function grade(ratio, secondary) {
  if (ratio < SMALL_TARGET) return 'FAIL';
  if (secondary) return 'PASS';
  return ratio < BODY_TARGET ? 'WARN' : 'PASS';
}

/** 页面清单里的 path 已经带 /#/（例如 /#/llm/apps），只补 ?win=24h。 */
const urlOf = p => `${BASE}${p}${p.includes('?') ? '&' : '?'}win=24h`;

// ---------------- 干跑：不启动浏览器，验「取色 / 判定 / 声明」三块逻辑 ----------------
function dryRun() {
  const checks = [];
  const check = (name, pass, got) => checks.push({ name, pass: !!pass, got: got == null ? '' : String(got) });

  // 1) 每页注入的探针源码必须是合法 JS（模板拼接写坏了这里就会炸，不用等浏览器）
  for (const page of PAGES) {
    let err = '';
    try { new Function('return ' + probeSource(page)); } catch (e) { err = e instanceof Error ? e.message : String(e); }
    check(`探针源码可编译 ${page.key}`, !err, err || `选择器 ${selectorsOf(page).length} 个`);
  }

  // 2) ECharts option 取值路径（fixture 的形状照抄 src/ui.tsx Chart / ScoreHistogram）
  const uiChart = {
    legend: { bottom: 0, textStyle: { color: '#4a5a66', fontSize: 12 } },
    xAxis: { type: 'time', axisLabel: { color: '#4a5a66', fontSize: 12 } },
    yAxis: [{ type: 'value', axisLabel: { color: '#4a5a66', fontSize: 12 } }, { axisLabel: { color: '#7a8794', fontSize: 11 } }],
  };
  const a = chartColorChannels(uiChart);
  check('Chart option → 3 个通道（xAxis/yAxis/legend）',
    a.length === 3 && a[0].name === 'xAxis.axisLabel' && a[1].name === 'yAxis.axisLabel' && a[2].name === 'legend.textStyle',
    a.map(c => `${c.name}=${c.color}/${c.fontSize}`).join(' '));

  const hist = {
    xAxis: { type: 'category', axisLabel: { color: '#7a8794', fontSize: 10 } },
    yAxis: { type: 'value', axisLabel: { color: '#4a5a66', fontSize: 12 } },
    legend: { show: false },
  };
  const b2 = chartColorChannels(hist);
  check('ScoreHistogram（legend 没写颜色）→ 2 个通道',
    b2.length === 2 && b2[0].color === '#7a8794' && b2[0].fontSize === 10,
    b2.map(c => `${c.name}=${c.color}/${c.fontSize}`).join(' '));

  check('title.textStyle 也能取到',
    chartColorChannels({ title: { textStyle: { color: '#333333', fontSize: 14 } } }).map(c => c.name).join(',') === 'title.textStyle',
    JSON.stringify(chartColorChannels({ title: { textStyle: { color: '#333333', fontSize: 14 } } })));

  check('没有显式颜色的 option → 0 通道（不伪造）',
    chartColorChannels({ xAxis: { axisLabel: {} }, legend: { show: false } }).length === 0,
    JSON.stringify(chartColorChannels({ xAxis: { axisLabel: {} }, legend: { show: false } })));

  check('颜色不是字符串（渐变对象）→ 跳过',
    chartColorChannels({ xAxis: { axisLabel: { color: { type: 'linear' } } } }).length === 0,
    '[]');

  // 3) 色彩数学（WCAG 锚点）
  const lib = colorLib();
  check('contrast(黑, 白) = 21', Math.abs(lib.contrast([0, 0, 0], [255, 255, 255]) - 21) < 0.005, lib.contrast([0, 0, 0], [255, 255, 255]).toFixed(3));
  check('contrast(#767676, 白) ≈ 4.54（WCAG 常见锚点）',
    Math.abs(lib.contrast([118, 118, 118], [255, 255, 255]) - 4.54) < 0.01,
    lib.contrast([118, 118, 118], [255, 255, 255]).toFixed(3));
  const half = lib.over([255, 0, 0, 0.5], [255, 255, 255]);
  check('50% 红叠白 = rgb(255,127.5,127.5)',
    Math.abs(half[0] - 255) < 0.01 && Math.abs(half[1] - 127.5) < 0.01 && Math.abs(half[2] - 127.5) < 0.01,
    half.map(v => Math.round(v)).join(','));

  // 4) 判定门槛
  check('grade(2.9, 小字) = FAIL', grade(2.9, true) === 'FAIL', grade(2.9, true));
  check('grade(3.4, 小字) = PASS（AA large 达标）', grade(3.4, true) === 'PASS', grade(3.4, true));
  check('grade(3.4, 正文) = WARN（不达 AA 正文但高于下限）', grade(3.4, false) === 'WARN', grade(3.4, false));
  check('grade(4.6, 正文) = PASS', grade(4.6, false) === 'PASS', grade(4.6, false));

  // 5) 页面声明完整性
  const keys = PAGES.map(p => p.key);
  check('页面 key 不重复', new Set(keys).size === keys.length, keys.join(','));
  check('有图表的页面都声明了 charts',
    PAGES.filter(p => p.charts).map(p => p.key).join(',') === 'quality-evals,score-analytics',
    PAGES.filter(p => p.charts).map(p => p.key).join(','));
  check('标注页不声明 .tbl（空态没有表格）',
    !PAGES.find(p => p.key === 'annotations').sels.includes('tbl-td') && !PAGES.find(p => p.key === 'annotations').sels.includes('pill'),
    PAGES.find(p => p.key === 'annotations').sels.join(','));
  check('全局集没有被重复声明',
    PAGES.every(p => GLOBAL_SELS.every(g => !p.sels.includes(g))),
    GLOBAL_SELS.join(','));

  const bad = checks.filter(c => !c.pass);
  console.log(`DRY 干跑（不开浏览器）BASE 未使用，页面 ${PAGES.length} 个，模式 ${MODES.join('+')}`);
  for (const c of checks) console.log(`${c.pass ? 'PASS' : 'FAIL'} ${c.name}${c.pass ? `（${c.got}）` : ` → ${c.got}`}`);
  console.log(`\n共 ${checks.length} 项：通过 ${checks.length - bad.length} / 失败 ${bad.length}`);
  console.log(bad.length ? 'exit 1' : 'exit 0');
  process.exit(bad.length ? 1 : 0);
}

if (DRY) dryRun();

let UNSAFE = true; // browser_run_code_unsafe 是否可用（不可用时退化为固定等待 + readyState 轮询）

/**
 * 等页面「真的画完」：先等文档 networkidle，再看 Resource Timing 条目是否停止增长
 * （单页应用换路由不会重新加载文档，只等 networkidle 会立刻返回），最后固定等 SETTLE_MS。
 */
async function settle() {
  if (UNSAFE) {
    const r = await b.call('browser_run_code_unsafe', {
      code: `async (page) => {
        try { await page.waitForLoadState('networkidle', { timeout: 8000 }); } catch (e) {}
        try {
          await page.evaluate(async () => {
            const n = () => performance.getEntriesByType('resource').length;
            let last = -1, stable = 0;
            for (let i = 0; i < 24 && stable < 3; i++) {
              const c = n();
              stable = c === last ? stable + 1 : 0;
              last = c;
              await new Promise(r => setTimeout(r, 250));
            }
          });
        } catch (e) {}
        await page.waitForTimeout(${SETTLE_MS});
        return 'ok';
      }`,
    });
    if (!r.err) return;
    UNSAFE = false;
    console.log('[warn] browser_run_code_unsafe 不可用，networkidle 退化为固定等待 + readyState 轮询');
  }
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    const st = await b.ev('document.readyState');
    if (st === 'complete') break;
    await sleep(200);
  }
  await sleep(SETTLE_MS);
}

/** 应用主题：浅色=去掉 data-theme（默认值），深色=setAttribute('data-theme','dark')。 */
async function applyTheme(mode) {
  const want = JSON.stringify(mode);
  const applied = await b.ev(`(() => {
    const d = document.documentElement;
    if (${want} === 'dark') d.setAttribute('data-theme', 'dark');
    else d.removeAttribute('data-theme');
    try { localStorage.setItem('obs:theme', ${want}); } catch (e) {}
    return d.getAttribute('data-theme') || 'light';
  })()`);
  await sleep(200); // 主题 token 变了，等一帧让整棵树重算样式
  return applied;
}

/**
 * 重载当前文档。图表页必须重载：option 里的颜色是 React 渲染时用 cssVar() 取的，
 * 直接改 data-theme 只会让 CSS 生效，不会触发 src/ui.tsx 里 useTheme() 的订阅
 * （只有 setTheme() 才通知订阅者），于是 getOption() 返回的仍是上一个主题的颜色——
 * 拿旧 fg 配新 bg 就是伪造数据。重载后 index.html 在首帧前按 localStorage['obs:theme'] 应用主题，
 * React 以目标主题挂载，option 的颜色才是这一档主题的真实值。
 */
async function reload() {
  if (UNSAFE) {
    const r = await b.call('browser_run_code_unsafe', {
      code: `async (page) => { try { await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }); } catch (e) {} return 'ok'; }`,
    });
    if (!r.err) return;
  }
  await b.ev('(() => { setTimeout(() => location.reload(), 0); return "reloading"; })()');
  await sleep(500); // 给导航一点时间，避免读到旧文档的 readyState
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    const st = await b.ev('document.readyState');
    if (st === 'complete') return;
    await sleep(200);
  }
  throw new Error('reload 超时');
}

const b = await start();
try {
  await b.call('browser_resize', { width: 1440, height: 900 });
  const declaredTotal = pages.reduce((n, p) => n + selectorsOf(p).length, 0);
  console.log(`BASE=${BASE} MODE=${MODE} 页面=${pages.length}/${PAGES.length} 声明采样点=${declaredTotal}（含全局 ${GLOBAL_SELS.length} 个/页）`);
  if (PAGE_FILTER) console.log(`PAGES 过滤：${pages.map(p => p.key).join(', ')}`);
  console.log('列：状态 页面 模式 采样点 比值 fg/bg（最差 5 条里给字号与门槛）');

  const measured = []; // 量化成功的行
  const skipped = []; // 找不到 / 不可见 / 透明文字 / 图表读不到颜色
  const perPage = new Map(); // key → { selRows, declared, chartRows, chartSkips, chartSource }
  let failed = 0; // 没能量化的页面（导航失败 / 采样失败 / 超时）——不算通过

  for (const mode of MODES) {
    for (const page of pages) {
      const url = urlOf(page.path);
      const timeoutMs = page.charts ? PAGE_TIMEOUT_MS * 2 : PAGE_TIMEOUT_MS; // 图表页多一次重载
      let out = null;
      let failure = '';
      try {
        let timer = null;
        out = await Promise.race([
          (async () => {
            const nav = await b.nav(url);
            if (nav.err) throw new Error('navigate failed: ' + String(nav.text || '').slice(0, 160));
            await settle();
            let applied = await applyTheme(mode);
            if (applied !== mode) throw new Error(`主题未生效：期望 ${mode}，实际 ${applied}`);
            if (page.charts) {
              // 图表 option 的颜色跟着 React 渲染走，必须在目标主题下重载一次（见 reload 注释）
              const originBefore = await b.ev('performance.timeOrigin');
              await reload();
              await settle();
              const originAfter = await b.ev('performance.timeOrigin');
              // 没真重载 = option 还停在上一个主题的颜色，宁可报错也不拿旧 fg 配新 bg
              if (typeof originBefore === 'number' && originBefore === originAfter) {
                throw new Error('重载未发生（图表 option 会停留在上一个主题的颜色）');
              }
              applied = await b.ev('document.documentElement.getAttribute("data-theme") || "light"');
              if (applied !== mode) throw new Error(`重载后主题丢失：期望 ${mode}，实际 ${applied}`);
            }
            return await b.ev(probeSource(page));
          })(),
          new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), timeoutMs); }),
        ]).finally(() => clearTimeout(timer));
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e);
      }

      const stat = perPage.get(page.key) ?? { selRows: 0, declared: 0, chartRows: 0, chartSkips: 0, chartSource: [] };
      stat.declared += selectorsOf(page).length;
      perPage.set(page.key, stat);

      if (!out || !out.rows) {
        failed += 1;
        const why = failure === 'timeout' ? `${timeoutMs}ms 超时` : '导航/采样失败';
        console.log(`ERROR ${page.path} ${mode} - ${failure || '采样结果为空'}（${why}）`);
        continue;
      }

      const info = out.chartInfo || { source: 'none', hosts: 0, channels: 0 };
      const chartNote = page.charts ? ` 图表=${info.source}${info.hosts ? `×${info.hosts}` : ''}` : '';
      const lines = [];
      let pageRows = 0; // 选择器行
      let pageChartRows = 0; // 图内文字行
      for (const r of out.rows) {
        if (!r.found) {
          skipped.push({ page: page.path, mode, name: r.name, reason: r.reason, chart: !!r.chart });
          if (r.chart) stat.chartSkips += 1;
          lines.push(`SKIP  ${page.path} ${mode} ${r.name} - ${r.reason}`);
          continue;
        }
        const secondary = SECONDARY.has(r.name) || r.fontSize < 14 || r.chart === true;
        const status = grade(r.ratio, secondary);
        const row = { page: page.path, mode, name: r.name, status, secondary, ...r };
        measured.push(row);
        if (r.chart) { pageChartRows += 1; stat.chartRows += 1; } else pageRows += 1;
        lines.push(`${status} ${page.path} ${mode} ${r.name} ${r.ratio.toFixed(2)} ${hex(r.fg)} / ${hex(r.bg)}`);
      }
      stat.selRows += pageRows;
      if (page.charts && info.source !== 'none' && !stat.chartSource.includes(info.source)) stat.chartSource.push(info.source);

      console.log(`# ${page.path} ${mode} 页面底=${hex(out.pageBg)} data-theme=${out.theme} 采样 ${pageRows}/${selectorsOf(page).length} 选择器${page.charts ? ` + ${pageChartRows} 图表行` : ''}${chartNote}`);
      for (const l of lines) console.log(l);

      // 一条都没采到 = 页面没渲染出来（空页），不能当通过。
      if (pageRows + pageChartRows === 0) {
        failed += 1;
        console.log(`ERROR ${page.path} ${mode} - 未采样到任何可见元素（页面可能没渲染出来）`);
      }
    }
  }

  // ---------------- 汇总 ----------------
  const count = s => measured.filter(r => r.status === s).length;
  const fails = count('FAIL');
  const chartRowsAll = measured.filter(r => r.chart).length;
  console.log('\n=== 汇总 ===');
  console.log(`量化 ${measured.length} 条（其中图内文字 ${chartRowsAll} 条）：PASS ${count('PASS')} / WARN ${count('WARN')} / FAIL ${fails}；跳过 ${skipped.length} 条；未量化页面 ${failed} 次`);
  for (const mode of MODES) {
    const inMode = measured.filter(r => r.mode === mode);
    const tally = s => inMode.filter(r => r.status === s).length;
    console.log(`  ${mode.padEnd(5)} 量化 ${inMode.length} 条：PASS ${tally('PASS')} / WARN ${tally('WARN')} / FAIL ${tally('FAIL')}`);
  }

  // 每页采样数：选择器行「实采/声明」+ 图内文字行（两种模式相加）
  console.log('每页采样数（实采/声明，含全局 ' + GLOBAL_SELS.map(k => SEL[k].name).join('/') + '）：');
  for (const page of pages) {
    const s = perPage.get(page.key);
    if (!s) continue;
    const chartPart = page.charts
      ? ` 图内文字 ${s.chartRows} 行${s.chartSkips ? `（${s.chartSkips} 跳过）` : ''}${s.chartSource.length ? `（源=${s.chartSource.join('+')}）` : ''}`
      : '';
    console.log(`  ${page.key.padEnd(20)} ${s.selRows}/${s.declared}${chartPart}`);
  }

  const worst = [...measured].sort((a, z) => a.ratio - z.ratio).slice(0, 5);
  console.log('最差 5 条：');
  for (const r of worst) {
    const limit = r.secondary ? SMALL_TARGET : BODY_TARGET;
    const kind = r.chart ? '图内文字/小字' : r.secondary ? '小字/次要' : '正文';
    console.log(`  ${r.ratio.toFixed(2)} ${r.status} ${r.page} ${r.mode} ${r.name} ${hex(r.fg)} / ${hex(r.bg)}「${r.text}」（${r.fontSize}px ${kind}，门槛 ${limit.toFixed(1)}）`);
  }

  if (skipped.length) {
    const byReason = new Map();
    for (const s of skipped) byReason.set(s.reason, (byReason.get(s.reason) || 0) + 1);
    console.log('跳过原因：' + [...byReason].map(([k, v]) => `${k}×${v}`).join(' '));
    const chartSkips = skipped.filter(s => s.chart);
    if (chartSkips.length) {
      const chartReason = new Map();
      for (const s of chartSkips) chartReason.set(s.reason, (chartReason.get(s.reason) || 0) + 1);
      console.log('图内文字未量化：' + [...chartReason].map(([k, v]) => `${k}×${v}`).join(' ')
        + '（echarts-global-missing = 页面里没有 window.echarts，canvas 上的文字颜色不可读，按设计不猜）');
    }
  }

  const exitCode = fails > 0 || failed > 0 ? 1 : 0;
  console.log(`\nexit ${exitCode}${fails > 0 ? `（存在 ${fails} 条 FAIL）` : ''}${failed > 0 ? `（${failed} 个页面未能量化，不算通过）` : ''}`);
  process.exit(exitCode);
} finally {
  b.close();
}
