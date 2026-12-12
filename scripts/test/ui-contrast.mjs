// 「AI 可观测」页面的深色/浅色文本对比度量化（WCAG 2.x）。
//
// 产物不是「有没有 bug」，而是可逐行核对的比值表：页面 × 模式 × 选择器 → fg/bg + ratio。
// 口径：
//   · fg = 首个可见且带文字的元素的计算色 color；
//   · bg = 从该元素向上找到的第一个非 transparent 的 backgroundColor，若为半透明（rgba/color-mix）
//     就叠到页面底 --page 上（:root 的 --page，深色在 [data-theme="dark"] 里覆盖）；
//   · 对比度 = (L1 + 0.05) / (L2 + 0.05)，L 用 sRGB → linear 标准公式
//     （c/255 ≤ 0.03928 ? c/255/12.92 : ((c/255+0.055)/1.055)^2.4，系数 .2126/.7152/.0722）；
//   · 颜色串一律交给浏览器自己解析（画到 1×1 canvas 再读回像素），所以 rgb()/rgba()/
//     color(srgb …)/color-mix()/oklch() 都能落到同一个 sRGB 空间，不需要正则猜格式；
//   · 抽屉/弹窗类的文本只在打开时才存在，大多数页面会被记为 SKIP（not-found），这是预期行为，
//     不影响其余选择器的量化。
//
// 阈值（WCAG AA）：
//   正文（font-size ≥ 14px）        目标 4.5:1
//   小字 / 次要文字（< 14px，或 .dim/.card-sub/.kpi-foot）  目标 3.0:1（AA large）
//   判定：< 3.0 记 FAIL（exit 1）；正文 3.0–4.5 记 WARN（不达 AA 正文，但仍高于 AA large 下限，
//   留作待修项而不是直接红）；小字 ≥ 3.0 即 PASS。
//
// 用法：
//   node scripts/test/ui-contrast.mjs
//   BASE=http://127.0.0.1:5273 THEME=dark node scripts/test/ui-contrast.mjs
//   BASE / THEME（light|dark|both，默认 both）
// 退出码：存在 FAIL 或页面未能量化（导航/采样失败、超时、一条都没采到）→ 1，否则 0。单页超时 45s。
//
// 浏览器走仓库既有的 scripts/pwlib.mjs（Playwright MCP，headless），和其余 ui-*.mjs 一致，
// 不新增 npm 依赖。
import { start } from '../pwlib.mjs';

const BASE = (process.env.BASE || process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const THEME = String(process.env.THEME || 'both').toLowerCase();
if (!['light', 'dark', 'both'].includes(THEME)) {
  console.log(`THEME=${THEME} 无效（只接受 light|dark|both）`);
  process.exit(2);
}
const THEMES = THEME === 'both' ? ['light', 'dark'] : [THEME];
const PAGE_TIMEOUT_MS = 45_000;
const SETTLE_MS = 800; // 每次导航后固定等这么久（再叠加 network idle）
const BODY_TARGET = 4.5;
const SMALL_TARGET = 3.0;

const PAGES = [
  '/#/llm/apps',
  '/#/sessions',
  '/#/quality?tab=evals',
  '/#/score-analytics',
  '/#/score-configs',
  '/#/quality?tab=prompts',
  '/#/llm/playground',
  '/#/quality?tab=experiments',
  '/#/annotations',
];

/** 采样清单：名字只用于报告，sel 是实际选择器（.btn 排除 ghost，两者分开量化）。 */
const SELECTORS = [
  { name: 'body', sel: 'body' },
  { name: '.dim', sel: '.dim' },
  { name: '.card-sub', sel: '.card-sub' },
  { name: '.kpi-label', sel: '.kpi-label' },
  { name: '.kpi-foot', sel: '.kpi-foot' },
  { name: '.tbl td', sel: '.tbl tbody td' },
  { name: '.tbl th', sel: '.tbl thead th' },
  { name: '.btn', sel: '.btn:not(.btn-ghost)' },
  { name: '.btn-ghost', sel: '.btn-ghost' },
  { name: '.pill', sel: '.pill' },
  { name: '.seg button', sel: '.seg button' },
  { name: '.tab', sel: '.tab' },
  { name: '.facet', sel: '.facet-row' },
  { name: '.e-why', sel: '.e-why' },
  { name: 'drawer', sel: '.drawer-body, .drawer-head' },
  { name: 'modal', sel: '.modal-title, .modal-body' },
];

/** 设计系统里明确定义为「次要文字」的类（字号 ≥ 14px 也按 3.0 门槛算）。 */
const SECONDARY = new Set(['.dim', '.card-sub', '.kpi-foot']);

/** 页内采样：返回 { theme, pageBg, rows }。颜色解析/合成/对比度都在页内做完，只回传数字。 */
const SAMPLE_JS = `(() => {
  const SELECTORS = ${JSON.stringify(SELECTORS)};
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
  /** top 盖在 base 上（alpha 合成）。 */
  function over(top, base) {
    const a = top[3];
    return [top[0] * a + base[0] * (1 - a), top[1] * a + base[1] * (1 - a), top[2] * a + base[2] * (1 - a), 1];
  }
  function lin(c) { const s = c / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); }
  function lum(c) { return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]); }
  function contrast(a, b) {
    const l1 = lum(a), l2 = lum(b);
    const hi = Math.max(l1, l2), lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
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
  const rows = [];
  for (const s of SELECTORS) {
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
      fg: [Math.round(fg[0]), Math.round(fg[1]), Math.round(fg[2])],
      bg: [Math.round(bg[0]), Math.round(bg[1]), Math.round(bg[2])],
      ratio: Math.round(contrast(fg, bg) * 100) / 100,
      fontSize: Math.round(parseFloat(cs.fontSize) * 10) / 10,
      text: (pick.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 24),
    });
  }
  return { theme: root.getAttribute('data-theme') || 'light', pageBg: pageBg.slice(0, 3).map(v => Math.round(v)), rows };
})()`;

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

const b = await start();
try {
  await b.call('browser_resize', { width: 1440, height: 900 });
  console.log(`BASE=${BASE} THEME=${THEME} 页面=${PAGES.length} 选择器=${SELECTORS.length}`);
  console.log('列：状态 页面 模式 选择器 比值 fg/bg（括号内是字号与判定门槛，仅最差 5 条里给）');

  const measured = []; // 量化成功的行
  const skipped = []; // 找不到 / 不可见 / 透明文字
  let failed = 0; // 没能量化的页面（导航失败 / 采样失败 / 超时）——不算通过

  for (const mode of THEMES) {
    for (const path of PAGES) {
      const url = urlOf(path);
      let out = null;
      let failure = '';
      try {
        let timer = null;
        out = await Promise.race([
          (async () => {
            const nav = await b.nav(url);
            if (nav.err) throw new Error('navigate failed: ' + String(nav.text || '').slice(0, 160));
            await settle();
            const applied = await applyTheme(mode);
            if (applied !== mode) throw new Error(`主题未生效：期望 ${mode}，实际 ${applied}`);
            return await b.ev(SAMPLE_JS);
          })(),
          new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), PAGE_TIMEOUT_MS); }),
        ]).finally(() => clearTimeout(timer));
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e);
      }

      if (!out || !out.rows) {
        failed += 1;
        const why = failure === 'timeout' ? `${PAGE_TIMEOUT_MS}ms 超时` : '导航/采样失败';
        console.log(`ERROR ${path} ${mode} - ${failure || '采样结果为空'}（${why}）`);
        continue;
      }

      console.log(`# ${path} ${mode} 页面底=${hex(out.pageBg)} data-theme=${out.theme}`);
      let pageRows = 0;
      for (const r of out.rows) {
        if (!r.found) {
          skipped.push({ page: path, mode, name: r.name, reason: r.reason });
          console.log(`SKIP  ${path} ${mode} ${r.name} - ${r.reason}`);
          continue;
        }
        const secondary = SECONDARY.has(r.name) || r.fontSize < 14;
        const status = grade(r.ratio, secondary);
        const row = { page: path, mode, name: r.name, status, secondary, ...r };
        measured.push(row);
        pageRows += 1;
        console.log(`${status} ${path} ${mode} ${r.name} ${r.ratio.toFixed(2)} ${hex(r.fg)} / ${hex(r.bg)}`);
      }
      // 一条都没采到 = 页面没渲染出来（空页），不能当通过。
      if (pageRows === 0) {
        failed += 1;
        console.log(`ERROR ${path} ${mode} - 未采样到任何可见元素（页面可能没渲染出来）`);
      }
    }
  }

  // ---------------- 汇总 ----------------
  const count = s => measured.filter(r => r.status === s).length;
  const fails = count('FAIL');
  console.log('\n=== 汇总 ===');
  console.log(`量化 ${measured.length} 条：PASS ${count('PASS')} / WARN ${count('WARN')} / FAIL ${fails}；跳过 ${skipped.length} 条；未量化页面 ${failed} 次`);
  for (const mode of THEMES) {
    const inMode = measured.filter(r => r.mode === mode);
    const tally = s => inMode.filter(r => r.status === s).length;
    console.log(`  ${mode.padEnd(5)} 量化 ${inMode.length} 条：PASS ${tally('PASS')} / WARN ${tally('WARN')} / FAIL ${tally('FAIL')}`);
  }

  const worst = [...measured].sort((a, z) => a.ratio - z.ratio).slice(0, 5);
  console.log('最差 5 条：');
  for (const r of worst) {
    const limit = r.secondary ? SMALL_TARGET : BODY_TARGET;
    const kind = r.secondary ? '小字/次要' : '正文';
    console.log(`  ${r.ratio.toFixed(2)} ${r.status} ${r.page} ${r.mode} ${r.name} ${hex(r.fg)} / ${hex(r.bg)}「${r.text}」（${r.fontSize}px ${kind}，门槛 ${limit.toFixed(1)}）`);
  }

  if (skipped.length) {
    const byReason = new Map();
    for (const s of skipped) byReason.set(s.reason, (byReason.get(s.reason) || 0) + 1);
    console.log('跳过原因：' + [...byReason].map(([k, v]) => `${k}×${v}`).join(' '));
  }

  const exitCode = fails > 0 || failed > 0 ? 1 : 0;
  console.log(`\nexit ${exitCode}${fails > 0 ? `（存在 ${fails} 条 FAIL）` : ''}${failed > 0 ? `（${failed} 个页面未能量化，不算通过）` : ''}`);
  process.exit(exitCode);
} finally {
  b.close();
}
