// 基础设施四页（主机 / 数据库 / 中间件 / 容器）在「未配置指标数据源」环境下的验收回归。
//
// 背景：四个页面刚从 mock 换成真实数据（GET /api/v1/infra/*），本机没有配置 PROM_URL，
// 所以四个端点全部 503 —— 这正是本套件要守的底线：
//   · 页面必须明说「数据源未配置」并指出 PROM_URL，且给一个真的能点的重试；
//   · 绝不画空表 / 空图，也不显示 0.0% / 0 核 这类假指标（接口没给就什么都不画）；
//   · 深链 /hosts/<name> 直接打开时抽屉要开，没数据也要有错误态 + 关闭回列表的出口。
//
// 旧断言里属于「页面已删能力」的部分（不要再按它们写断言）：
//   · 主机地图 Host Map（多格子 + Fill by/Group by）—— 随 mock 一起删除；
//   · 「示例数据」Pill 徽标 —— 换成数据源徽标 infra-source-badge（未配置数据源 / prometheus）；
//   · 基础设施页的 KPI 卡与「N 个实例均值」脚注 —— 现在没有 KPI，行内指标就是 KPI；
//   · 「KPI = 实例列均值」类同源断言 —— 没有 KPI 就没有这条口径；
//   · 表格行 > 0 / 下钻看到容器行 —— 依赖真实数据，本环境 503 时行数为 0；
//   · /hosts/<name> 是独立详情页 —— 现在详情是抽屉（infra-detail），关闭即回列表。
//
// 用法：node scripts/test/ui-infra.mjs [base]
import { start } from '../pwlib.mjs';

const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const res = [];
const chk = (name, ok, detail = '') => {
  res.push([name, ok]);
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  · ' + detail));
};

const b = await start();
const ev = (js) => b.ev(js);
const q = (tid) => `document.querySelector('[data-testid="${tid}"]')`;
const has = (tid) => ev(`!!${q(tid)}`);
const txt = (tid) => ev(`(()=>{const e=${q(tid)};return e?(e.innerText||'').trim():null})()`);

/** 轮询到 fn 返回真值为止（返回最后一次的值）。固定 sleep 在慢机器上既慢又假绿。 */
async function until(fn, ms = 20000, gap = 250) {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(gap);
  }
  return last;
}

/** 假指标的两类形状：带单位的数字（0.0% / 3 核 / 1.2 MiB / 4 B/s）与 NaN/undefined 文本。 */
const FAKE_METRIC = /\d+(?:\.\d+)?\s*(?:%|核|B\/s|KiB|MiB|GiB|TiB)/g;
const BROKEN_TEXT = /NaN|undefined/g;
const fakeHits = (t) => String(t ?? '').match(FAKE_METRIC) ?? [];
const brokenHits = (t) => String(t ?? '').match(BROKEN_TEXT) ?? [];

/** 打开一个页面并等它自己的根节点渲染出来（按 root testid 认页，避免拿到上一页的 DOM）。 */
async function openPage(hash, rootTid) {
  await b.nav(B + '/#' + hash);
  await until(async () => (await has(rootTid)) === true, 20000);
  return pageSnap(rootTid);
}

function pageSnap(rootTid) {
  return ev(`(()=>{
    const root = ${q(rootTid)};
    return {
      root: !!root,
      title: (document.querySelector('.ph-title h1')?.innerText || '').trim(),
      groups: [...document.querySelectorAll('.rail-group.active .rail-l1-label')].map((x) => x.textContent.trim()),
      navItems: (() => {
        const g = [...document.querySelectorAll('.rail-group')]
          .find((x) => (x.querySelector('.rail-l1-label')?.textContent || '').trim() === '基础设施');
        return g ? [...g.querySelectorAll('.rail-item')].map((x) => x.textContent.trim()) : [];
      })(),
      text: root ? root.innerText : '',
      tables: root ? root.querySelectorAll('table').length : 0,
      rows: root ? root.querySelectorAll('tbody tr').length : 0,
      kpis: root ? root.querySelectorAll('.kpi').length : 0,
      canvases: root ? root.querySelectorAll('canvas').length : 0,
      testids: [...document.querySelectorAll('[data-testid]')].map((e) => e.getAttribute('data-testid')),
    };
  })()`);
}

/** 点错误块里的「重试」（区分「按钮不存在」与「点了没反应」）。 */
const clickRetry = (tid) => ev(`(()=>{
  const box = ${q(tid)};
  if (!box) return 'missing';
  const btn = [...box.querySelectorAll('button')].find((x) => /重试/.test(x.textContent || ''));
  if (!btn) return 'no-button';
  btn.click();
  return 'ok';
})()`);

/** 点页头的「刷新」（infra 页 header 里的刷新按钮，loading 时 disabled）。 */
const clickRefresh = () => ev(`(()=>{
  const btn = [...document.querySelectorAll('.ph-actions button')]
    .find((x) => /^刷新/.test((x.textContent || '').trim()));
  if (!btn) return 'missing';
  if (btn.disabled) return 'disabled';
  btn.click();
  return 'ok';
})()`);

/** 等待某页的错误块重新出现并带上 PROM_URL（重试会先清 error 再重取，所以要轮询）。 */
const waitErrWithPromUrl = (tid) => until(async () => {
  const t = await txt(tid);
  return t && /PROM_URL/.test(String(t)) ? String(t) : null;
}, 20000);

/** 四个资源页的 DOM 契约：根节点 testid 用来认页，kind 为空表示容器页（端点/文案都不同）。 */
const PAGES = [
  { hash: '/hosts', label: '主机', kind: 'host', root: 'infra-kind-host', err: 'infra-error' },
  { hash: '/databases', label: '数据库', kind: 'db', root: 'infra-kind-db', err: 'infra-error' },
  { hash: '/middleware', label: '中间件', kind: 'middleware', root: 'infra-kind-middleware', err: 'infra-error' },
  { hash: '/containers', label: '容器', kind: null, root: 'containers-page', err: 'containers-error' },
];

async function run() {
  // ---- 1~4. 四页都能打开：标题正确 + 归组「基础设施」 ----------------------
  const seen = [];
  for (const p of PAGES) {
    const snap = await openPage(p.hash, p.root);
    const err = await until(() => txt(p.err), 20000);
    const badge = p.kind ? await until(() => txt('infra-source-badge'), 8000) : null;
    seen.push({ ...p, snap, err: String(err ?? ''), badge: String(badge ?? '') });
    chk(`${p.label} 页可打开：标题「${p.label}」+ 左侧归组「基础设施」`,
      snap.root === true && snap.title.startsWith(p.label) && snap.groups.includes('基础设施'),
      JSON.stringify({ hash: p.hash, root: snap.root, title: snap.title, groups: snap.groups, navItems: snap.navItems }));
  }
  const infra = seen.filter((p) => p.kind);
  const box = seen.find((p) => !p.kind);

  // ---- 4b. 左侧「基础设施」分组列出四个资源页（IA 不能被改散） ----------------
  const navItems = seen[0].snap.navItems;
  chk('左侧「基础设施」分组含 主机/容器/数据库/中间件',
    ['主机', '容器', '数据库', '中间件'].every((x) => navItems.includes(x)),
    JSON.stringify(navItems));

  // ---- 5. 三个基础设施页的 503 降级文案 ------------------------------------
  chk('基础设施三页 503 明说「未配置」+「PROM_URL」+ 状态码',
    infra.every((p) => /未配置/.test(p.err) && /PROM_URL/.test(p.err) && /503/.test(p.err)),
    JSON.stringify(infra.map((p) => [p.label, p.err.slice(0, 120)])));

  // ---- 6. 数据源徽标如实写「未配置数据源」（不冒充 prometheus） -------------
  chk('基础设施三页数据源徽标写「未配置数据源」',
    infra.every((p) => p.badge.trim() === '未配置数据源'),
    JSON.stringify(infra.map((p) => [p.label, p.badge])));

  // ---- 7. 无假数据：不画空表、不出 KPI、不出现带单位的假指标 ---------------
  const infraFake = infra.map((p) => ({
    label: p.label,
    tables: p.snap.tables,
    rows: p.snap.rows,
    kpis: p.snap.kpis,
    canvases: p.snap.canvases,
    tableId: p.snap.testids.includes('infra-table'),
    fake: fakeHits(p.snap.text),
    broken: brokenHits(p.snap.text),
  }));
  chk('基础设施三页不画空表/假指标（无表格、无行、无 KPI、无 N%/N 核）',
    infraFake.every((f) => f.tables === 0 && f.rows === 0 && f.kpis === 0 && f.canvases === 0
      && f.tableId === false && f.fake.length === 0 && f.broken.length === 0),
    JSON.stringify(infraFake));

  // ---- 8. 容器页 503 降级文案 --------------------------------------------
  chk('容器页 503 明说「未配置」+「PROM_URL」+ 状态码',
    /未配置/.test(box.err) && /PROM_URL/.test(box.err) && /503/.test(box.err),
    box.err.slice(0, 200));

  // ---- 9. 容器页无数据：透视/散点/表格都不渲染，且无 NaN/undefined --------
  const boxIds = ['containers-table', 'containers-pivot', 'containers-scatter'];
  const boxFake = {
    ids: boxIds.filter((t) => box.snap.testids.includes(t)),
    tables: box.snap.tables,
    rows: box.snap.rows,
    kpis: box.snap.kpis,
    fake: fakeHits(box.snap.text),
    broken: brokenHits(box.snap.text),
  };
  chk('容器页无数据时不渲染表格/透视/散点，且无 NaN/undefined 与假指标',
    boxFake.ids.length === 0 && boxFake.tables === 0 && boxFake.rows === 0 && boxFake.kpis === 0
    && boxFake.fake.length === 0 && boxFake.broken.length === 0,
    JSON.stringify(boxFake));

  // ---- 10. 容器页重试：可点，仍 503，页面不崩 ------------------------------
  const boxClick = await clickRetry('containers-error');
  const boxErrAgain = await waitErrWithPromUrl('containers-error');
  const boxAlive = await has('containers-page');
  chk('容器页「重试」可点：仍 503 且页面不崩',
    boxClick === 'ok' && !!boxErrAgain && boxAlive === true,
    `click=${boxClick} err=${JSON.stringify(String(boxErrAgain ?? '').slice(0, 100))} page=${boxAlive}`);

  // ---- 11. 基础设施页重试：可点，仍 503，页面不崩 --------------------------
  await openPage('/hosts', 'infra-kind-host');
  await until(() => txt('infra-error'), 20000);
  const infraClick = await clickRetry('infra-error');
  const infraErrAgain = await waitErrWithPromUrl('infra-error');
  const infraAlive = await has('infra-page');
  chk('基础设施页「重试」可点：仍 503 且页面不崩',
    infraClick === 'ok' && !!infraErrAgain && infraAlive === true,
    `click=${infraClick} err=${JSON.stringify(String(infraErrAgain ?? '').slice(0, 100))} page=${infraAlive}`);

  // ---- 12. 页头「刷新」可点（换时间窗锚点重发请求）后仍降级、不崩 ----------
  const refreshClick = await clickRefresh();
  const refreshErr = await waitErrWithPromUrl('infra-error');
  const refreshSane = await ev(`(()=>{
    const roots = document.querySelectorAll('[data-testid="infra-page"]').length;
    const bad = document.body.innerText.match(/Cannot read|is not a function|Something went wrong|NaN|undefined/g) || [];
    return { roots, bad };
  })()`);
  chk('页头「刷新」可点：重新查询后仍降级且页面不崩',
    refreshClick === 'ok' && !!refreshErr && refreshSane?.roots === 1 && (refreshSane?.bad ?? []).length === 0,
    `click=${refreshClick} err=${JSON.stringify(String(refreshErr ?? '').slice(0, 100))} page=${JSON.stringify(refreshSane)}`);

  // ---- 13. 深链 /hosts/<name>：抽屉直接打开 -------------------------------
  await b.nav(B + '/#/hosts/node-prod');
  await until(async () => (await has('infra-detail')) === true, 20000);
  const drawer = await ev(`(()=>{
    const d = ${q('infra-detail')};
    return {
      open: !!d,
      text: d ? d.innerText : '',
      canvases: d ? d.querySelectorAll('canvas').length : 0,
      rows: d ? d.querySelectorAll('tbody tr').length : 0,
      hash: location.hash,
    };
  })()`);
  chk('深链 /hosts/node-prod 直接打开抽屉并显示主机名',
    drawer.open === true && /node-prod/.test(drawer.text) && drawer.hash === '#/hosts/node-prod',
    JSON.stringify({ open: drawer.open, hash: drawer.hash, head: drawer.text.slice(0, 80) }));

  // ---- 14. 深链抽屉的 503 降级：明说未配置，不画空图 ----------------------
  const drawerErr = await waitErrWithPromUrl('infra-detail-error');
  chk('深链抽屉 503 明说「未配置」+「PROM_URL」，且无空图/假指标',
    !!drawerErr && /未配置/.test(String(drawerErr)) && drawer.canvases === 0 && drawer.rows === 0
    && fakeHits(drawer.text).length === 0 && brokenHits(drawer.text).length === 0,
    JSON.stringify({ err: String(drawerErr ?? '').slice(0, 120), canvases: drawer.canvases, rows: drawer.rows, fake: fakeHits(drawer.text) }));

  // ---- 15. 深链的出口：关闭抽屉回到主机列表 -------------------------------
  const closeClick = await ev(`(()=>{const e=${q('infra-close')};if(!e)return 'missing';e.click();return 'ok'})()`);
  const closed = await until(async () => (await has('infra-detail')) === false, 10000);
  const afterClose = await ev(`(()=>({hash: location.hash, page: !!${q('infra-page')}, err: !!${q('infra-error')}}))()`);
  chk('抽屉可关闭：回到主机列表 #/hosts 且列表仍按 503 降级',
    closeClick === 'ok' && closed === true && afterClose?.hash === '#/hosts'
    && afterClose?.page === true && afterClose?.err === true,
    JSON.stringify({ click: closeClick, closed, after: afterClose }));

  // ---- 16. 控制台无 error -------------------------------------------------
  // 本环境 /api/v1/infra/* 必然 503，浏览器会把失败的请求本身记成一条 console error
  // （网络层噪声，不是页面异常）；favicon.ico 同理。剔除「favicon + 预期内的 infra 503」
  // 后必须一条不剩：React 报错、未捕获异常、渲染崩溃、infra 端点返回非 503 都会落在这里。
  // 其它端点（shell 的 facets/envs 等）的失败只报告不判定，否则会被别的车道改动带着飘。
  const cons = await b.call('browser_console_messages', { level: 'error' });
  const lines = String(cons.text || '').split('\n').map((s) => s.trim())
    .filter((l) => /^\[(error|ERROR)\]/.test(l));
  const favicon = lines.filter((l) => /favicon\.ico/.test(l));
  const netFail = lines.filter((l) => /Failed to load resource/.test(l) && !favicon.includes(l));
  const infra503 = netFail.filter((l) => /status of 503/.test(l) && /\/api\/v1\/infra\//.test(l));
  const otherNet = netFail.filter((l) => !infra503.includes(l));
  const unexpected = lines.filter((l) => !favicon.includes(l) && !netFail.includes(l));
  chk('全站无 console error（忽略 favicon.ico 与预期的 /api/v1/infra/* 503）',
    unexpected.length === 0 && infra503.length > 0,
    `${unexpected.length} 条意外：${JSON.stringify(unexpected).slice(0, 400)} · infra 503 噪声 ${infra503.length} 条`
    + ` · 已忽略 favicon ${favicon.length} 条、其它端点网络噪声 ${otherNet.length} 条：${JSON.stringify(otherNet).slice(0, 300)}`);
}

let fatal = null;
try {
  await run();
} catch (e) {
  fatal = e;
} finally {
  if (fatal) chk('套件执行未抛异常', false, String((fatal && fatal.stack) || fatal).slice(0, 400));
  try { b.close(); } catch { /* 已退出 */ }
}

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
process.exit(bad.length ? 1 : 0);
