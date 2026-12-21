// 仪表盘（平台 / 基础设施衔接）交互回归。
//
// 覆盖：唯一导入入口、Grafana 经典 JSON 预览/导入、变量 URL、Panel JSON 检查、
// Kafka 自动关联、中间件页打开相关仪表盘并保留时间窗、移动端网格。
// 需要先启动 obs（或 vite dev）。脚本只通过页面与真实 API 操作，不直接改库。
// 用法：node scripts/test/ui-dashboards.mjs [base]
import { start } from '../pwlib.mjs';

const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SHOTS = process.env.UI_SHOTS === '1';
const suffix = String(Date.now());
const uid = `ui-kafka-${suffix}`;
const title = `UI Kafka ${suffix}`;
const results = [];
const check = (name, ok, detail = '') => {
  results.push([name, ok]);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ' · ' + detail}`);
};

const dashboard = {
  title,
  uid,
  description: 'Kafka broker health',
  tags: ['kafka', 'ui-test'],
  schemaVersion: 42,
  editable: true,
  templating: {
    list: [
      {
        name: 'cluster',
        label: 'Cluster',
        type: 'custom',
        query: 'prod,staging',
        multi: true,
        includeAll: true,
        current: { value: '$__all' },
      },
    ],
  },
  panels: [
    {
      id: 1,
      type: 'row',
      title: 'Kafka',
      gridPos: { x: 0, y: 0, w: 24, h: 1 },
      panels: [],
    },
    {
      id: 2,
      type: 'stat',
      title: 'Brokers',
      gridPos: { x: 0, y: 1, w: 8, h: 7 },
      targets: [{ refId: 'A', expr: 'sum(kafka_brokers{cluster=~"$cluster"})' }],
      fieldConfig: { defaults: { unit: 'short' }, overrides: [] },
      options: {},
    },
    {
      id: 3,
      type: 'timeseries',
      title: 'Messages in',
      gridPos: { x: 8, y: 1, w: 16, h: 7 },
      targets: [{ refId: 'A', expr: 'sum(rate(kafka_server_brokertopicmetrics_messages_in_total{cluster=~"$cluster"}[$__interval]))' }],
      fieldConfig: { defaults: { unit: 'reqps' }, overrides: [] },
      options: {},
    },
  ],
};

const b = await start();
const shot = async (name) => {
  if (!SHOTS) return;
  await sleep(300);
  await b.shot(`/tmp/${name}.png`);
};
try {
  await b.call('browser_resize', { width: 1440, height: 900 });
  await b.nav(`${B}/#/platform/dashboards`);
  await waitFor(async () => b.ev(`!!document.querySelector('[data-testid="dashboards-page"]')`));
  await shot('pw-dashboards-list');
  check('列表页有唯一导入入口', await b.ev(`!!document.querySelector('[data-testid="dashboards-import"]')`));
  await b.ev(`(()=>{
    const g=[...document.querySelectorAll('.rail-group')].find(x=>x.querySelector('.rail-l1-label')?.textContent.trim()==='基础设施');
    if (g && !g.classList.contains('open')) g.querySelector('.rail-l1')?.click();
    return !!g;
  })()`);
  const infraMenu = await waitFor(async () => b.ev(`(()=>{
    const g=[...document.querySelectorAll('.rail-group')].find(x=>x.querySelector('.rail-l1-label')?.textContent.trim()==='基础设施');
    return JSON.stringify(g?[...g.querySelectorAll('.rail-item')].map(x=>x.textContent.trim()):[]) === JSON.stringify(['主机','容器','数据库','中间件']);
  })()`), 3_000);
  check('基础设施四项菜单保持不变', infraMenu);

  await b.call('browser_click', { element: '导入 JSON', target: '[data-testid="dashboards-import"]' });
  await waitFor(async () => b.ev(`!!document.querySelector('[data-testid="dashboard-import-json"]')`));
  await setInput('[data-testid="dashboard-import-json"]', JSON.stringify(dashboard));
  await b.call('browser_click', { element: '预览导入', target: '[data-testid="dashboard-import-preview"]' });
  const previewReady = await waitFor(async () => b.ev(`!!document.querySelector('[data-testid="dashboard-import-report"]')`), 12_000);
  const previewText = String(await b.ev(`document.querySelector('[data-testid="dashboard-import-report"]')?.innerText || ''`));
  check('导入先走 dry-run 预览并识别 Kafka 组件', previewReady && /Kafka/.test(previewText) && /panels\s*3/.test(previewText), previewText.slice(0, 300));
  const dryRunLookup = await api(`/platform/dashboards/${encodeURIComponent(uid)}`);
  check('dry-run 未写入仪表盘', dryRunLookup.status === 404, dryRunLookup.status);

  await b.call('browser_click', { element: '确认导入', target: '[data-testid="dashboard-import-confirm"]' });
  const viewerReady = await waitFor(async () => {
    const hash = decodeURIComponent(String(await b.ev('location.hash')));
    return hash.includes(`/platform/dashboards/${uid}`) && await b.ev(`!!document.querySelector('[data-testid="dashboard-page"]')`);
  }, 20_000);
  check('导入后进入仪表盘查看页', viewerReady, await b.ev('location.hash'));
  check('导入面板进入查询网格', await b.ev(`document.querySelectorAll('.dash-panel').length >= 3 && !!document.querySelector('[data-testid="dashboard-grid"]')`));
  const geometry = await b.ev(`(()=>{
    const grid=document.querySelector('.dash-grid');
    const gs=grid?getComputedStyle(grid):null;
    const panels=[...document.querySelectorAll('.dash-panel')].map(x=>x.getBoundingClientRect());
    let overlap=false;
    for(let i=0;i<panels.length;i++) for(let j=i+1;j<panels.length;j++) {
      const a=panels[i], c=panels[j];
      if (Math.min(a.right,c.right)-Math.max(a.left,c.left)>2 && Math.min(a.bottom,c.bottom)-Math.max(a.top,c.top)>2) overlap=true;
    }
    const inner=document.querySelector('.dash-panel-inner');
    return {
      cols:gs?.gridTemplateColumns.split(' ').length || 0,
      rowGap:gs?.rowGap || '',
      autoRows:gs?.gridAutoRows || '',
      panelHead:document.querySelector('.dash-panel-head')?.getBoundingClientRect().height || 0,
      bg:inner?getComputedStyle(inner).backgroundColor:'',
      overlap,
    };
  })()`);
  check('桌面使用 Grafana 24 列 / 30px 行 / 8px 间距且面板不重叠',
    geometry.cols === 24 && geometry.rowGap === '8px' && geometry.autoRows === '30px'
      && Math.round(geometry.panelHead) === 32 && geometry.bg !== 'rgba(0, 0, 0, 0)' && !geometry.overlap,
    JSON.stringify(geometry));
  await shot('pw-dashboard-view');
  check('Grafana 变量以 All 初始化', String(await b.ev(`document.querySelector('[data-testid="dashboard-variables"]')?.innerText || ''`)).includes('All'));

  await b.ev(`document.querySelector('.dash-variable-trigger')?.click()`);
  const optionText = String(await b.ev(`document.querySelector('.dash-variable-menu')?.innerText || ''`));
  check('多值变量菜单包含全部选项', /All/.test(optionText) && /prod/.test(optionText) && /staging/.test(optionText), optionText);
  await b.ev(`(()=>{const b=[...document.querySelectorAll('.dash-variable-option')].find(x=>x.textContent.trim()==='prod'); b?.click(); return !!b})()`);
  await waitFor(async () => String(await b.ev('location.hash')).includes('var-cluster=prod'), 5_000);
  check('多值变量选择写入 URL', String(await b.ev('location.hash')).includes('var-cluster=prod'), await b.ev('location.hash'));
  await b.ev(`(()=>{if(!document.querySelector('.dash-variable-menu')) document.querySelector('.dash-variable-trigger')?.click(); return 1})()`);
  await b.ev(`(()=>{const b=[...document.querySelectorAll('.dash-variable-option')].find(x=>x.textContent.trim()==='All'); b?.click(); return !!b})()`);
  const allUrl = await waitFor(async () => {
    const hash = decodeURIComponent(String(await b.ev('location.hash')));
    return hash.includes('var-cluster=$__all') || hash.includes('var-cluster=__all__');
  }, 5_000);
  check('All 选择可写回 URL', allUrl, await b.ev('location.hash'));
  await b.ev(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`);

  const panelInspect = await b.ev(`(()=>{
    const details=document.querySelector('[data-testid="dash-panel-2"] .dash-menu');
    details?.setAttribute('open','');
    const item=[...details.querySelectorAll('.dash-menu-popover button')].find(x=>/Panel JSON/.test(x.textContent||''));
    item?.click();
    return !!item;
  })()`);
  await waitFor(async () => b.ev(`!!document.querySelector('[data-testid="dashboard-inspect-drawer"] .dash-inspect-json')`), 5_000);
  const jsonText = String(await b.ev(`document.querySelector('.dash-json')?.innerText || ''`));
  check('Panel JSON 可从面板菜单检查', panelInspect && jsonText.includes('"type": "stat"'), jsonText.slice(0, 120));
  await b.ev(`document.querySelector('.dash-inspect-head .explore-icon-btn')?.click()`);

  await b.nav(`${B}/#/middleware?win=6h&component=kafka`);
  await waitFor(async () => b.ev(`!!document.querySelector('[data-testid="infra-page"]')`), 20_000);
  check('中间件页保留 Kafka 组件筛选', await b.ev(`document.querySelector('[data-testid="infra-component-kafka"]')?.getAttribute('aria-selected') === 'true'`));
  check('基础设施页没有导入入口', await b.ev(`!document.querySelector('[data-testid="dashboards-import"]')`));
  await waitFor(async () => {
    const n = Number(await b.ev(`document.querySelector('.dash-related-count')?.textContent || 0`));
    return n > 0;
  }, 10_000);
  await b.call('browser_click', { element: '相关仪表盘', target: '[data-testid="related-dashboards-middleware"]' });
  const relatedReady = await waitFor(async () => b.ev(`!!document.querySelector('[data-testid="related-dashboard-${uid}"]')`), 10_000);
  check('Kafka 中间件页列出导入的仪表盘', relatedReady);
  await shot('pw-dashboard-related');
  await b.call('browser_click', { element: '打开相关仪表盘', target: `[data-testid="related-dashboard-${uid}"]` });
  await waitFor(async () => b.ev(`!!document.querySelector('[data-testid="dashboard-page"]')`), 15_000);
  const linkedParams = String(await b.ev(`location.hash.split('?')[1] || ''`));
  check('从基础设施打开时保留 win 与来源',
    linkedParams.includes('win=6h') && decodeURIComponent(linkedParams).includes('from=components/middleware/kafka'),
    linkedParams);
  const backText = String(await b.ev(`document.querySelector('[data-testid="dashboard-back-to-infra"]')?.innerText || ''`));
  check('仪表盘页提供返回 Kafka 的入口', /Kafka/.test(backText), backText);
  await b.call('browser_click', { element: '返回 Kafka', target: '[data-testid="dashboard-back-to-infra"]' });
  await waitFor(async () => b.ev(`!!document.querySelector('[data-testid="infra-page"]')`), 10_000);
  const returned = String(await b.ev('location.hash'));
  check('返回中间件页不丢时间窗和组件',
    returned.includes('/middleware') && returned.includes('win=6h') && returned.includes('component=kafka'),
    returned);

  await b.call('browser_resize', { width: 390, height: 844 });
  await b.nav(`${B}/#/platform/dashboards/${encodeURIComponent(uid)}?win=6h`);
  await waitFor(async () => b.ev(`!!document.querySelector('[data-testid="dashboard-grid"]')`), 15_000);
  const mobile = await b.ev(`(()=>{
    const g=document.querySelector('.dash-grid');
    const c=document.querySelector('.dash-studio-canvas');
    const panels=[...document.querySelectorAll('.dash-panel')];
    return {
      direction:g?getComputedStyle(g).flexDirection:'',
      overflow:panels.every(p=>p.getBoundingClientRect().right<=Math.max(c.getBoundingClientRect().right,innerWidth)+2),
      count:panels.length,
    };
  })()`);
  check('移动端面板按单列重排且不横向溢出',
    mobile.direction === 'column' && mobile.overflow && mobile.count >= 3,
    JSON.stringify(mobile));
  await shot('pw-dashboard-mobile');
} finally {
  await api(`/platform/dashboards/${encodeURIComponent(uid)}`, { method: 'DELETE' }).catch(() => {});
  b.close();
}

const failed = results.filter(([, ok]) => !ok);
process.exitCode = failed.length ? 1 : 0;

async function waitFor(fn, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(200);
  }
  return false;
}

async function setInput(selector, value) {
  return b.ev(`(()=>{
    const el=document.querySelector(${JSON.stringify(selector)});
    if(!el) return false;
    const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto,'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input',{bubbles:true}));
    return true;
  })()`);
}

async function api(path, init = {}) {
  try {
    const res = await fetch(`${B}/api/v1${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
    });
    let data = null;
    const text = await res.text();
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  } catch (err) {
    return { status: 0, data: { error: String(err) } };
  }
}
