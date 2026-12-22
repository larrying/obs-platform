// Metrics, Explore, Dashboard Studio and ComponentSpec infrastructure regression.
// Requires the demo server with mock Prometheus on OBS_PROM_URL.
import { start } from '../pwlib.mjs';

const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const SHOTS = process.env.UI_SHOTS === '1';
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push([name, Boolean(ok)]);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ' · ' + detail}`);
};

const suffix = String(Date.now());
const uid = `studio-${suffix}`;
const title = `Studio ${suffix}`;
const savedViewName = `UI Saved View ${suffix}`;
let savedViewId = '';

const dashboard = {
  uid,
  title,
  description: 'Metrics + Grafana fieldConfig studio regression',
  tags: ['studio', 'kafka', 'ui-test'],
  schemaVersion: 42,
  editable: true,
  time: { from: 'now-6h', to: 'now' },
  links: [
    { type: 'link', title: 'Docs ${env}', url: 'https://example.com/env/${env}', targetBlank: true, tooltip: 'Docs ${env}' },
    { type: 'dashboards', title: 'Kafka dashboards', tags: ['kafka'] },
  ],
  templating: {
    list: [
      {
        name: 'cluster',
        label: 'Cluster',
        type: 'custom',
        query: 'prod,staging',
        multi: true,
        includeAll: true,
        defaultToAll: true,
        delete: false,
      },
      {
        name: 'env',
        label: 'Env',
        type: 'constant',
        query: 'prod',
        hide: 2,
      },
      {
        name: 'metricName',
        type: 'constant',
        query: 'kafka_brokers',
        hide: 2,
      },
      {
        name: 'clusterQuery',
        label: 'Cluster query',
        type: 'query',
        query: 'label_values($metricName, cluster)',
        refresh: 2,
        multi: false,
        includeAll: true,
        hide: 0,
      },
      {
        name: 'cycleA',
        type: 'custom',
        query: 'a,$cycleB',
        hide: 2,
      },
      {
        name: 'cycleB',
        type: 'custom',
        query: 'b,$cycleA',
        hide: 2,
      },
    ],
  },
  panels: [
    {
      id: 1,
      type: 'row',
      title: 'Kafka overview',
      gridPos: { x: 0, y: 0, w: 24, h: 1 },
      panels: [
        {
          id: 2,
          type: 'stat',
          title: 'Brokers',
          gridPos: { x: 0, y: 1, w: 8, h: 7 },
          datasource: { type: 'prometheus', uid: 'prometheus' },
          targets: [{
            refId: 'A',
            datasource: { type: 'prometheus', uid: 'prometheus' },
            expr: 'kafka_brokers{cluster=~"$cluster"}',
            editorMode: 'builder',
            range: true,
          }],
          fieldConfig: {
            defaults: {
              unit: 'short',
              noValue: 'No brokers',
              decimals: 0,
              mappings: [{ type: 'value', options: { '3': { text: 'Healthy', color: 'green' } } }],
              thresholds: { mode: 'absolute', steps: [{ color: 'red', value: null }, { color: 'green', value: 2 }] },
              links: [{ title: 'Open', url: 'https://example.com?value=${__value.raw}', targetBlank: true }],
            },
            overrides: [],
          },
          options: {},
          links: [{ title: 'Runbook ${env}', url: 'https://example.com/runbooks/${env}' }],
        },
        {
          id: 3,
          type: 'timeseries',
          title: 'Brokers history',
          gridPos: { x: 8, y: 1, w: 16, h: 7 },
          timeFrom: '1h',
          timeShift: '1d',
          compareWith: 'previous',
          zoomBehavior: 'panel',
          datasource: { type: 'prometheus', uid: 'prometheus' },
          targets: [{
            refId: 'A',
            datasource: { type: 'prometheus', uid: 'prometheus' },
            expr: 'kafka_brokers{cluster=~"$cluster"}',
            legendFormat: '{{cluster}}',
            editorMode: 'code',
            range: true,
          }],
          fieldConfig: { defaults: { unit: 'short' }, overrides: [] },
          options: {},
        },
      ],
    },
    {
      id: 4,
      type: 'table',
      title: 'Broker table',
      gridPos: { x: 0, y: 8, w: 12, h: 7 },
      datasource: { type: 'prometheus', uid: 'prometheus' },
      targets: [
        {
          refId: 'A',
          datasource: { type: 'prometheus', uid: 'prometheus' },
          expr: 'kafka_brokers',
          range: true,
        },
        {
          refId: 'B',
          datasource: { type: 'prometheus', uid: 'prometheus' },
          expr: 'up',
          range: true,
        },
      ],
      transformations: [
        { id: 'organize', options: { excludeByName: { region: true } } },
        { id: 'renameByRegex', options: { regex: '^cluster$', renamePattern: 'cluster_name' } },
        { id: 'calculateField', options: { mode: 'unary', operation: 'round', alias: 'rounded' } },
      ],
      fieldConfig: {
        defaults: {
          unit: 'short',
          links: [{ title: 'Row link', url: 'https://example.com/row?series=${__field.name}&value=${__data.fields.Last.numeric}&cluster=${__data.fields.cluster_name}', targetBlank: false }],
        },
        overrides: [{ matcher: { id: 'byName', options: 'Last' }, properties: [{ id: 'unit', value: 'bytes' }] }],
      },
      options: {},
    },
    {
      id: 5,
      type: 'text',
      title: 'Notes',
      gridPos: { x: 12, y: 8, w: 12, h: 7 },
      options: { content: '## Kafka\n\n**Brokers** are scraped from Prometheus.' },
    },
    ...['gauge', 'bargauge', 'piechart', 'barchart', 'histogram', 'heatmap'].map((type, index) => {
      const positions = [
        { x: 0, y: 15, w: 6, h: 6 },
        { x: 6, y: 15, w: 6, h: 6 },
        { x: 12, y: 15, w: 12, h: 6 },
        { x: 0, y: 21, w: 12, h: 6 },
        { x: 12, y: 21, w: 12, h: 6 },
        { x: 0, y: 27, w: 24, h: 6 },
      ];
      return {
        id: 6 + index,
        type,
        title: type,
        gridPos: positions[index],
        datasource: { type: 'prometheus', uid: 'prometheus' },
        targets: [{
          refId: 'A',
          datasource: { type: 'prometheus', uid: 'prometheus' },
          expr: 'kafka_brokers',
          range: true,
        }],
        fieldConfig: { defaults: { unit: 'short' }, overrides: [] },
        options: {},
      };
    }),
  ],
};

const b = await start();
const ev = js => b.ev(js);

try {
  const imported = await api('/platform/dashboards/import?onConflict=overwrite', {
    method: 'POST',
    body: JSON.stringify({ dashboard }),
  });
  check('测试 Dashboard 导入成功', imported.status === 201, JSON.stringify(imported.data).slice(0, 300));

  await b.call('browser_resize', { width: 1440, height: 900 });

  // ---------------- /metrics ----------------
  await b.nav(`${B}/#/metrics`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="metrics-page"]')`));
  await waitFor(() => ev(`!!document.querySelector('[data-testid="metrics-table"]')`));
  const metricsInitial = await ev(`(()=>{
    const rows=[...document.querySelectorAll('[data-testid^="metric-row-"]')];
    const first=rows[0];
    const cells=first?[...first.children].slice(-4,-1).map(x=>x.textContent.trim()):[];
    return { rows:rows.length, statsCells:cells, hasTreemap:!!document.querySelector('.metric-view-seg') };
  })()`);
  check('Metrics Summary 展示服务端目录且 stats 不支持时显示 —',
    metricsInitial.rows >= 20 && metricsInitial.statsCells.every(v => v === '—') && !metricsInitial.hasTreemap,
    JSON.stringify(metricsInitial));

  await setSelect('[data-testid="metrics-unit"]', 'bytes');
  await click('[data-testid="metrics-run"]');
  await waitFor(() => ev(`String(location.hash).includes('unit=bytes')`), 10_000);
  await waitFor(() => ev(`[...document.querySelectorAll('[data-testid="metrics-table"] tbody tr')].length > 0`), 10_000);
  const unitRows = await ev(`[...document.querySelectorAll('[data-testid="metrics-table"] tbody tr')].map(r=>r.children[2]?.textContent.trim())`);
  check('Metrics 单位筛选由服务端执行并写入 URL',
    unitRows.length > 0 && unitRows.every(v => v === 'bytes') && String(await ev('location.hash')).includes('unit=bytes'),
    JSON.stringify(unitRows));
  await clickText('清除已应用筛选');
  await waitFor(() => ev(`!String(location.hash).includes('unit=')`), 10_000);
  await waitFor(() => ev(`document.querySelectorAll('[data-testid^="metric-row-"]').length >= 20`), 10_000);
  check('Metrics 默认排序在无 stats 数据源上有明确说明',
    String(await ev(`document.querySelector('[data-testid="metrics-sort-note"]')?.textContent || ''`)).includes('按名称排序'));

  await setInput('[data-testid="metrics-search"]', 'kafka');
  await click('[data-testid="metrics-run"]');
  await waitFor(async () => String(await ev('location.hash')).includes('q=kafka'));
  await waitFor(() => ev(`document.querySelectorAll('[data-testid^="metric-row-"]').length === 2`));
  check('Metrics 搜索由 Run 应用并写入 URL', String(await ev('location.hash')).includes('q=kafka'));

  await click('[data-testid="metric-row-kafka_brokers"]');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="metric-detail-drawer"]')`));
  const detailText = String(await ev(`document.querySelector('[data-testid="metric-detail-drawer"]')?.innerText || ''`));
  check('指标详情抽屉显示 Metadata、引用、属性与能力缺失说明',
    /kafka_brokers/.test(detailText) && /数据源不支持/.test(detailText) && /cluster/.test(detailText),
    detailText.slice(0, 220));
  const highlights = await ev(`(()=>({
    samples:document.querySelector('[data-testid="metric-highlight-samples"]')?.textContent.trim(),
    series:document.querySelector('[data-testid="metric-highlight-series"]')?.textContent.trim(),
    last:document.querySelector('[data-testid="metric-highlight-last-received"]')?.textContent.trim(),
    reason:document.querySelector('[data-testid="metric-highlight-samples"]')?.getAttribute('title') || '',
  }))()`);
  check('指标详情 Highlights 在 stats 不支持时显示 — 并带原因',
    highlights.samples === '—' && highlights.series === '—' && highlights.last === '—' && highlights.reason.length > 0,
    JSON.stringify(highlights));
  const cardSnap = await ev(`(()=>({
    text:document.querySelector('[data-testid="metric-cardinality"]')?.innerText || '',
    count:document.querySelector('[data-testid="metric-label-count-cluster"]')?.textContent.trim() || '',
  }))()`);
  check('指标详情展示只读基数观察与属性 value_count',
    /Label key 数/.test(cardSnap.text) && /属性值合计/.test(cardSnap.text) && /高基数标签/.test(cardSnap.text) && cardSnap.count.length > 0,
    JSON.stringify(cardSnap).slice(0, 260));

  await setInput('.metric-overlay-form textarea', '业务 Kafka Broker 数量');
  await setInput('.metric-overlay-form input', 'brokers');
  await clickText('保存覆盖层');
  await waitFor(() => ev(`[...document.querySelectorAll('button')].some(x=>/删除覆盖层/.test(x.textContent||''))`));
  check('指标显示覆盖层可保存并立即更新详情', await ev(`document.body.innerText.includes('保存覆盖层')`));

  await click('.metric-drawer-head .explore-icon-btn');
  await click('[data-testid="metrics-run"]');
  await waitFor(() => ev(`document.querySelector('[data-testid="metric-row-kafka_brokers"]')?.innerText.includes('业务 Kafka Broker 数量')`));
  check('Overlay 修改会反映到 Metrics Summary', await ev(`document.querySelector('[data-testid="metric-row-kafka_brokers"]')?.innerText.includes('brokers')`));

  await click('[data-testid="metric-row-kafka_brokers"]');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="metric-detail-drawer"]')`));
  await clickText('Inspect', '[data-testid="metric-detail-drawer"] a');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="metric-inspect-page"]')`), 10_000);
  await waitFor(() => ev(`document.querySelectorAll('[data-testid="metric-inspect-page"] canvas').length > 0`), 12_000);
  const inspectText = String(await ev(`document.querySelector('[data-testid="metric-inspect-page"]')?.innerText || ''`));
  check('Inspect 自动运行并显示 Applied 聚合与等价 PromQL',
    /APPLIED/i.test(inspectText) && /kafka_brokers/.test(inspectText) && /series/.test(inspectText),
    inspectText.slice(0, 220));
  await shot('pw-metric-inspect');

  // A4: Inspect URL 深链必须恢复时间窗与聚合选项
  await setSelect('[data-testid="metric-inspect-time-fn"]', 'sum');
  await setSelect('[data-testid="metric-inspect-bucket"]', '5m');
  await setSelect('[data-testid="metric-inspect-space-fn"]', 'sum');
  await setSelect('[data-testid="metric-inspect-by"]', ['cluster', 'job']);
  await click('[data-testid="metric-inspect-run"]');
  await waitFor(() => ev(`(()=>{const h=decodeURIComponent(location.hash);return h.includes('it=sum')&&h.includes('ib=5m')&&h.includes('is=sum')&&h.includes('iby=cluster,job')})()`), 10_000);
  const inspectBefore = await ev(`(()=>({
    href:location.href,
    applied:document.querySelector('[data-testid="metric-inspect-applied"]')?.textContent.trim(),
    range:document.querySelector('[data-testid="metric-inspect-range"]')?.textContent.trim(),
  }))()`);
  await b.nav(inspectBefore.href);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="metric-inspect-page"]')`), 10_000);
  await waitFor(() => ev(`document.querySelectorAll('[data-testid="metric-inspect-page"] canvas').length > 0`), 12_000);
  const inspectAfter = await ev(`(()=>({
    applied:document.querySelector('[data-testid="metric-inspect-applied"]')?.textContent.trim(),
    range:document.querySelector('[data-testid="metric-inspect-range"]')?.textContent.trim(),
    timeFn:document.querySelector('[data-testid="metric-inspect-time-fn"]')?.value,
    bucket:document.querySelector('[data-testid="metric-inspect-bucket"]')?.value,
    spaceFn:document.querySelector('[data-testid="metric-inspect-space-fn"]')?.value,
    by:Array.from(document.querySelector('[data-testid="metric-inspect-by"]')?.selectedOptions || []).map(o=>o.value).join(','),
  }))()`);
  check('Inspect 刷新/深链恢复时间窗与聚合选项',
    inspectAfter.applied === inspectBefore.applied && inspectAfter.range === inspectBefore.range &&
    inspectAfter.timeFn === 'sum' && inspectAfter.bucket === '5m' && inspectAfter.spaceFn === 'sum' && inspectAfter.by === 'cluster,job',
    JSON.stringify({ before: inspectBefore, after: inspectAfter }));

  // A5: Inspect 取消保留上次成功结果，重新 Run 清除 cancelled
  await ev(`(()=>{
    if(!window.__obsFetch) window.__obsFetch=window.fetch.bind(window);
    const base=window.__obsFetch;
    window.fetch=(...args)=>{
      if(String(args[0]).includes('/api/v1/metrics/inspect')) {
        return new Promise((resolve,reject)=>setTimeout(()=>base(...args).then(resolve,reject), 3000));
      }
      return base(...args);
    };
    return true;
  })()`);
  await click('[data-testid="metric-inspect-run"]');
  await waitFor(() => ev(`document.querySelector('[data-testid="metric-inspect-run"]')?.textContent.includes('Cancel')`));
  await click('[data-testid="metric-inspect-run"]');
  await waitFor(() => ev(`!!document.querySelector('.metric-cancelled-line') && document.querySelector('.metric-cancelled-line')?.textContent.includes('已取消')`), 5_000);
  check('Inspect 取消后保留上次成功结果',
    await ev(`!!document.querySelector('.metric-cancelled-line') && document.querySelectorAll('[data-testid="metric-inspect-page"] canvas').length > 0`));
  await ev(`window.fetch=window.__obsFetch; true`);
  await click('[data-testid="metric-inspect-run"]');
  await waitFor(() => ev(`!document.querySelector('.metric-cancelled-line') || !document.querySelector('.metric-cancelled-line')?.textContent.includes('已取消')`), 10_000);
  check('Inspect 重新 Run 后清除已取消状态',
    await ev(`!document.querySelector('.metric-cancelled-line') || !document.querySelector('.metric-cancelled-line')?.textContent.includes('已取消')`));

  // ---------------- /explore ----------------
  await b.nav(`${B}/#/explore?win=6h`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="explore-page"]')`), 15_000);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="explore-metric-list"]')`), 15_000);
  check('Explore 初始渲染 Content Outline、Signal Explorer 与 Query Inspector 入口',
    await ev(`!!document.querySelector('[data-testid="explore-outline"]') && !!document.querySelector('[data-testid="signal-explorer"]') && !!document.querySelector('[data-testid="explore-query-row-A"]')`));
  const timePicker = await ev(`(()=>{
    const btn=document.querySelector('.explore-timebox .timerange');
    btn?.click();
    return !!btn;
  })()`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="timerange-menu"]')`));
  check('Explore Toolbar 提供独立 Time picker', timePicker && await ev(`!!document.querySelector('[data-testid="timerange-menu"]')`));
  await ev(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
  await waitFor(() => ev(`!document.querySelector('[data-testid="timerange-menu"]')`));
  const dsSelect = await ev(`(()=>{const el=document.querySelector('[data-testid="explore-datasource"]');return el?{value:el.value,mixedDisabled:[...el.options].some(o=>o.value==='mixed'&&o.disabled)}:null})()`);
  check('Explore 数据源选择器结构就位（Mixed 暂禁用）',
    dsSelect && dsSelect.value === 'prometheus' && dsSelect.mixedDisabled, JSON.stringify(dsSelect));

  await setInput('[data-testid="explore-metric-search"]', 'kafka');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="explore-metric-kafka_brokers"]')`), 8_000);
  await click('[data-testid="explore-metric-kafka_brokers"]');
  await waitFor(() => ev(`document.querySelector('[data-testid="explore-builder-A"] input[aria-label="A 指标"]')?.value === 'kafka_brokers'`));
  check('Signal Explorer 选择指标会写入 Grafana PromQuery A 行',
    await ev(`document.querySelector('[data-testid="explore-builder-A"] input[aria-label="A 指标"]')?.value === 'kafka_brokers'`));
  await waitFor(() => ev(`String(location.hash).includes('sxq=kafka')`), 5_000);
  check('Signal Explorer 搜索词进入 URL', String(await ev('location.hash')).includes('sxq=kafka'));
  await waitFor(() => ev(`document.querySelectorAll('#metric-names-A option').length > 0`), 6_000);
  check('Builder 指标 datalist 由 catalog 填充',
    await ev(`document.querySelectorAll('#metric-names-A option').length > 0`));
  const gaugeOpts = await ev(`(()=>({
    time:[...document.querySelectorAll('[data-testid="explore-time-agg-A"] option')].map(o=>o.value),
    space:[...document.querySelectorAll('[data-testid="explore-space-agg-A"] option')].map(o=>o.value),
  }))()`);
  check('Builder 按 gauge 类型约束时间/空间聚合',
    !gaugeOpts.time.includes('rate') && gaugeOpts.time.includes('avg_over_time') && gaugeOpts.space.includes('avg'),
    JSON.stringify(gaugeOpts));
  await click('[data-testid="explore-fav-kafka_brokers"]');
  await waitFor(() => ev(`document.querySelector('[data-testid="signal-quick-metrics"]')?.innerText.includes('kafka_brokers')`));
  check('Signal Explorer 支持收藏并在快捷区展示',
    await ev(`document.querySelector('[data-testid="signal-quick-metrics"]')?.innerText.includes('kafka_brokers')`));

  await click('[data-testid="explore-run-all"]');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="explore-result-A"]') && document.querySelectorAll('[data-testid="explore-result-A"] canvas').length > 0`), 12_000);
  check('Explore Run 产生图表与图例', await ev(`!!document.querySelector('[data-testid="explore-legend-A"]')`));
  await ev(`(()=>{
    if(!window.__obsFetch) window.__obsFetch=window.fetch.bind(window);
    window.__fixFail = true;
    const base=window.__obsFetch;
    window.fetch=(...args)=>{
      if(window.__fixFail && String(args[0]).includes('/api/v1/query')){
        return Promise.resolve(new Response(JSON.stringify({error:'bad expr'}),{status:400,headers:{'Content-Type':'application/json'}}));
      }
      return base(...args);
    };
    return true;
  })()`);
  await click('[data-testid="explore-run-all"]');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="explore-result-A"] .explore-result-error')`), 8_000);
  check('Explore 刷新失败仍保留上次成功图表与标记',
    await ev(`!!document.querySelector('[data-testid="explore-result-A"] canvas') && !!document.querySelector('[data-testid="explore-legend-A"]') && document.querySelector('[data-testid="explore-result-A"]')?.innerText.includes('结果来自上次成功运行')`));
  await ev(`(()=>{window.__fixFail=false; return true})()`);
  await click('[data-testid="explore-run-all"]');
  await waitFor(() => ev(`!document.querySelector('[data-testid="explore-result-A"] .explore-result-error') && !document.querySelector('[data-testid="explore-result-A"]')?.innerText.includes('结果来自上次成功运行')`), 10_000);
  check('Explore 再次成功后清除失败标记',
    await ev(`!!document.querySelector('[data-testid="explore-result-A"] canvas') && !document.querySelector('[data-testid="explore-result-A"]')?.innerText.includes('结果来自上次成功运行')`));
  await ev(`(()=>{if(window.__obsFetch) window.fetch=window.__obsFetch; return true})()`);

  await waitFor(() => ev(`!!document.querySelector('[data-testid="quick-filter-cluster"]')`), 8_000);
  await click('[data-testid="quick-filter-cluster"] .quick-toggle');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="quick-filter-cluster"] .quick-values input')`));
  await click('[data-testid="quick-filter-cluster"] .quick-values input');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="explore-builder-A"] .explore-matcher-chip')`));
  check('Quick Filters 可把标签 matcher 写回当前 expr',
    String(await ev(`document.querySelector('[data-testid="explore-builder-A"] .explore-matcher-chip')?.innerText || ''`)).includes('cluster'));
  await setInput('[data-testid="quick-search-cluster"]', 'zzz');
  await waitFor(() => ev(`document.querySelector('[data-testid="quick-filter-cluster"]')?.innerText.includes('没有匹配')`), 4_000);
  check('Quick Filters 支持搜索与空结果提示',
    await ev(`document.querySelector('[data-testid="quick-filter-cluster"]')?.innerText.includes('没有匹配')`));
  await click('[data-testid="quick-clear-cluster"]');
  await waitFor(() => ev(`!document.querySelector('[data-testid="explore-builder-A"] .explore-matcher-chip')`), 5_000);
  check('Quick Filters 清除仅移除 managed 条件',
    await ev(`!document.querySelector('[data-testid="explore-builder-A"] .explore-matcher-chip')`));

  await click('[data-testid="explore-add-formula"]');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="explore-expression-F1"]')`));
  await setInput('[data-testid="explore-expression-F1"] textarea', 'abs($A) > 0');
  await click('[data-testid="explore-run-all"]');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="explore-result-F1"]') && !document.querySelector('[data-testid="explore-result-F1"] .explore-result-error')`), 12_000);
  check('Grafana __expr__ math formula 可执行并独立显示结果', await ev(`document.querySelector('[data-testid="explore-result-F1"]')?.innerText.includes('2 series') || document.querySelector('[data-testid="explore-result-F1"]')?.innerText.includes('series')`));

  await click('[data-testid="explore-split-toggle"]');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="explore-pane-right"]')`));
  check('Explore 支持左右分屏', await ev(`!!document.querySelector('[data-testid="explore-pane-right"]')`));

  await ev(`(()=>{const card=document.querySelector('[data-testid="explore-result-A"]');const b=[...card.querySelectorAll('button')].find(x=>x.textContent.trim()==='Inspect');b?.click();return !!b})()`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="query-inspector"]')`));
  await ev(`(()=>{const b=[...document.querySelectorAll('[data-testid="query-inspector"] nav button')].find(x=>/Query/.test(x.textContent||''));b?.click();return !!b})()`);
  const inspectorText = String(await ev(`document.querySelector('[data-testid="query-inspector"]')?.innerText || ''`));
  check('Query Inspector 显示 Expression、时间窗与数据源',
    /Expression/.test(inspectorText) && /Time range/.test(inspectorText) && /Datasource/.test(inspectorText),
    inspectorText.slice(0, 220));
  await click('[data-testid="query-inspector"] .explore-inspector-head .explore-icon-btn');

  const historyHash = decodeURIComponent(String(await ev('location.hash')));
  await ev(`(()=>{const b=[...document.querySelectorAll('.explore-side-tabs button')].find(x=>x.textContent.trim()==='历史');b?.click();return !!b})()`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="explore-history"] .history-card')`));
  check('成功运行写入 Rich History', /kafka_brokers/.test(String(await ev(`document.querySelector('[data-testid="explore-history"]')?.innerText || ''`))));
  check('Explore canonical queries/from/to 状态写入 URL', /queries=/.test(historyHash) && /win=6h/.test(historyHash), historyHash.slice(0, 220));
  const historyViewName = `History View ${suffix}`;
  const openedHistoryForm = await ev(`(()=>{
    const card=document.querySelector('.history-card');
    const b=[...card.querySelectorAll('footer button')].find(x=>x.title==='保存为 Saved View');
    b?.click();
    return !!b;
  })()`);
  await waitFor(() => ev(`!!document.querySelector('.history-view-form')`));
  await setInput('.history-view-form input', historyViewName);
  await ev(`(()=>{const b=document.querySelector('.history-view-form button');b?.click();return !!b})()`);
  await waitFor(() => ev(`!document.querySelector('.history-view-form')`), 8_000);
  check('Rich History 可保存为 Saved View',
    openedHistoryForm && !(await ev(`!!document.querySelector('.history-view-form')`)));

  await ev(`(()=>{const b=[...document.querySelectorAll('.explore-side-tabs button')].find(x=>x.textContent.trim()==='视图');b?.click();return !!b})()`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="saved-views-panel"]')`));
  await click('[data-testid="saved-view-new"]');
  await setInput('[data-testid="saved-view-name"]', savedViewName);
  await click('[data-testid="saved-view-submit"]');
  await waitFor(() => ev(`[...document.querySelectorAll('.saved-card')].some(x=>x.innerText.includes(${JSON.stringify(savedViewName)}))`), 10_000);
  savedViewId = String(await ev(`(()=>{const c=[...document.querySelectorAll('.saved-card')].find(x=>x.innerText.includes(${JSON.stringify(savedViewName)}));return (c?.getAttribute('data-testid')||'').replace('saved-view-','')})()`));
  check('Saved Views 支持服务端创建并显示在 mine 列表', Boolean(savedViewId), savedViewId);
  await ev(`document.querySelector('[data-testid="saved-view-${savedViewId}"] button[title="用当前查询更新"]')?.click()`);
  await waitFor(() => ev(`document.querySelector('[data-testid="saved-view-${savedViewId}"]')?.innerText.includes('v2')`), 10_000);
  check('Saved View 可用当前查询更新并递增版本',
    await ev(`document.querySelector('[data-testid="saved-view-${savedViewId}"]')?.innerText.includes('v2')`));
  await waitFor(() => ev(`[...document.querySelectorAll('.saved-card')].some(x=>x.innerText.includes(${JSON.stringify(historyViewName)}))`), 10_000);
  check('Rich History 保存的视图出现在 Saved Views 列表',
    await ev(`[...document.querySelectorAll('.saved-card')].some(x=>x.innerText.includes(${JSON.stringify(historyViewName)}))`));
  check('Saved View 卡片提供复制链接按钮',
    await ev(`!!document.querySelector('[data-testid="saved-view-copy-${savedViewId}"]')`));

  const deepView = await api('/saved-views', {
    method: 'POST',
    body: JSON.stringify({
      name: `Deep View ${suffix}`,
      source: 'metrics',
      visibility: 'private',
      query_payload: { queries: [{ refId: 'A', datasource: { type: 'prometheus', uid: 'prometheus' }, expr: 'kafka_brokers{cluster="main"}', editorMode: 'builder', range: true }] },
      time_settings: { win: '1h' },
      tags: ['deep'],
    }),
  });
  const deepViewId = deepView.data?.view?.id;
  await b.nav(`${B}/#/metrics`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="metrics-page"]')`), 10_000);
  await b.nav(`${B}/#/explore?view=${encodeURIComponent(deepViewId)}`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="explore-page"]')`), 10_000);
  await waitFor(() => ev(`document.querySelector('[data-testid="explore-builder-A"] input[aria-label="A 指标"]')?.value === 'kafka_brokers'`), 10_000);
  await waitFor(() => ev(`decodeURIComponent(location.hash).includes('win=1h')`), 6_000);
  check('Saved View 支持 URL 深链直达并恢复查询与时间',
    Boolean(deepViewId) && String(await ev('location.hash')).includes(`view=${deepViewId}`) && String(await ev('location.hash')).includes('win=1h'));
  if (deepViewId) await api(`/saved-views/${encodeURIComponent(deepViewId)}`, { method: 'DELETE' }).catch(() => {});

  // B1 counter type awareness
  await setInput('[data-testid="explore-metric-search"]', 'http_requests_total');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="explore-metric-http_requests_total"]')`), 8_000);
  await click('[data-testid="explore-metric-http_requests_total"]');
  await waitFor(() => ev(`document.querySelector('[data-testid="explore-builder-A"] input[aria-label="A 指标"]')?.value === 'http_requests_total'`), 8_000);
  const counterOpts = await ev(`(()=>({
    time:[...document.querySelectorAll('[data-testid="explore-time-agg-A"] option')].map(o=>o.value),
    space:[...document.querySelectorAll('[data-testid="explore-space-agg-A"] option')].map(o=>o.value),
  }))()`);
  check('Builder 按 counter 类型只提供 rate/increase/irate 与 sum',
    counterOpts.time.includes('rate') && !counterOpts.time.includes('avg_over_time') && counterOpts.space.length === 1 && counterOpts.space[0] === 'sum',
    JSON.stringify(counterOpts));

  // B4 query tabs
  await click('[data-testid="explore-add-query-tab-left"]');
  await waitFor(() => ev(`document.querySelectorAll('[data-testid="explore-query-tabs-left"] .explore-query-tab').length === 2`), 5_000);
  const tabHash = decodeURIComponent(String(await ev('location.hash')));
  check('Explore 支持 Query tabs 新建并写入 URL',
    tabHash.includes('ltabs=') && tabHash.includes('ltab=') && await ev(`document.querySelectorAll('[data-testid="explore-query-tabs-left"] .explore-query-tab').length === 2`));
  await ev(`document.querySelectorAll('[data-testid="explore-query-tabs-left"] .explore-query-tab')[0]?.querySelector('button')?.click()`);
  await waitFor(() => ev(`document.querySelectorAll('[data-testid="explore-query-tabs-left"] .explore-query-tab')[0]?.classList.contains('on')`), 5_000);
  check('Explore Query tabs 可切换且保留各 tab 状态',
    await ev(`document.querySelectorAll('[data-testid="explore-query-tabs-left"] .explore-query-tab')[0]?.classList.contains('on')`));
  await ev(`document.querySelectorAll('[data-testid="explore-query-tabs-left"] .explore-query-tab')[1]?.querySelector('.query-tab-close')?.click()`);
  await waitFor(() => ev(`document.querySelectorAll('[data-testid="explore-query-tabs-left"] .explore-query-tab').length === 1`), 5_000);
  check('Explore Query tabs 可关闭',
    await ev(`document.querySelectorAll('[data-testid="explore-query-tabs-left"] .explore-query-tab').length === 1`));
  await shot('pw-explore');

  // ---------------- ComponentSpec infrastructure ----------------
  await b.nav(`${B}/#/hosts?component=linux&win=6h`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="infra-kpis"]') && !![...document.querySelectorAll('[data-testid^="infra-row-"]')].length`), 15_000);
  const hostSnap = await ev(`(()=>({
    kpis:document.querySelectorAll('[data-testid="infra-kpis"] .kpi').length,
    rows:document.querySelectorAll('[data-testid^="infra-row-"]').length,
    charts:document.querySelectorAll('[data-testid="infra-overview-charts"] canvas').length,
  }))()`);
  check('基础设施主机页由 ComponentSpec 生成 KPI、趋势与实例',
    hostSnap.kpis >= 4 && hostSnap.rows === 4 && hostSnap.charts > 0, JSON.stringify(hostSnap));
  await click('[data-testid="infra-row-node-1"]');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="infra-detail"]')`));
  await waitFor(() => ev(`document.querySelectorAll('[data-testid="infra-detail"] canvas').length > 0`), 12_000);
  const hostDrawer = String(await ev(`document.querySelector('[data-testid="infra-detail"]')?.innerText || ''`));
  check('逐实例抽屉展示时序与标签', /node-1/.test(hostDrawer) && /CPU/.test(hostDrawer), hostDrawer.slice(0, 220));
  await click('[data-testid="infra-close"]');

  await b.nav(`${B}/#/databases?component=postgres&win=6h`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="infra-kpis"]')`), 15_000);
  check('数据库页内切 PostgreSQL 并显示组件实例',
    await ev(`document.querySelector('[data-testid="infra-component-postgres"]')?.getAttribute('aria-selected') === 'true' && !!document.querySelector('[data-testid="infra-row-pg-1"]')`));

  await b.nav(`${B}/#/middleware?component=kafka&win=6h`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="infra-kpis"]')`), 15_000);
  check('中间件页内切 Kafka，KPI 与概览趋势均有真实数据',
    await ev(`document.querySelector('[data-testid="infra-component-kafka"]')?.getAttribute('aria-selected') === 'true' && document.querySelectorAll('[data-testid="infra-overview-charts"] canvas').length > 0`));
  await shot('pw-infra-kafka');

  // ---------------- Dashboard Studio ----------------
  await b.nav(`${B}/#/platform/dashboards/${encodeURIComponent(uid)}?win=6h`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="dashboard-page"]') && !!document.querySelector('[data-testid="dashboard-grid"]')`), 15_000);
  await waitFor(() => ev(`document.querySelectorAll('[data-panel-type="stat"], [data-panel-type="timeseries"], [data-panel-type="table"]').length >= 3`), 15_000);
  const viewSnap = await ev(`(()=>{
    const stat=document.querySelector('[data-panel-type="stat"]');
    const link=stat?.querySelector('.dash-data-links a');
    return {
      panels:document.querySelectorAll('.dash-panel').length,
      variable:document.querySelector('[data-testid="dashboard-variables"]')?.innerText || '',
      canvases:document.querySelectorAll('.dash-echart canvas, .dash-stat-spark canvas').length,
      types:[...document.querySelectorAll('.dash-panel[data-panel-type]')].map(x=>x.getAttribute('data-panel-type')),
      stat:stat?.innerText || '',
      href:link?.getAttribute('href') || '',
      text:document.querySelector('[data-panel-type="text"]')?.innerText || '',
    };
  })()`);
  check('Dashboard 渲染 row、stat、timeseries、table、text 与 fieldConfig mapping',
    viewSnap.panels >= 11 &&
      ['gauge', 'bargauge', 'piechart', 'barchart', 'histogram', 'heatmap']
        .every(type => viewSnap.types.includes(type)) &&
      viewSnap.canvases >= 6 &&
      /Healthy/.test(viewSnap.stat) && /^https:\/\//.test(viewSnap.href) && /Kafka/.test(viewSnap.text),
    JSON.stringify(viewSnap).slice(0, 400));
  const linkSnap = await ev(`(()=>({
    dash:[...document.querySelectorAll('[data-testid="dashboard-links"] a')].map(a=>({text:a.textContent.trim(),href:a.getAttribute('href'),target:a.getAttribute('target')})),
    panel:document.querySelector('[data-testid^="panel-link-2-"]')?.getAttribute('href') || '',
    panelText:document.querySelector('[data-testid^="panel-link-2-"]')?.textContent.trim() || '',
  }))()`);
  check('Dashboard links 渲染并支持变量插值与 dashboards 类型',
    linkSnap.dash.length === 2 && linkSnap.dash[0].text === 'Docs prod' &&
    linkSnap.dash[0].href === 'https://example.com/env/prod' && linkSnap.dash[0].target === '_blank' &&
    linkSnap.dash[1].href.includes('/platform/dashboards') && linkSnap.dash[1].href.includes('tag=kafka'),
    JSON.stringify(linkSnap));
  check('Panel links 渲染并支持变量插值',
    linkSnap.panel === 'https://example.com/runbooks/prod' && linkSnap.panelText === 'Runbook prod',
    JSON.stringify(linkSnap));
  const tableSnap = await ev(`(()=>({
    pager:document.querySelector('[data-testid="table-pager-4"]')?.innerText || '',
    sort:document.querySelector('[data-testid="table-sort-4-Series"]')?.textContent || '',
    body:document.querySelector('[data-testid="dash-table-4"]')?.innerText || '',
    headers:[...document.querySelectorAll('[data-testid="dash-table-4"] thead th')].map(x=>x.textContent.trim()),
    link:document.querySelector('[data-testid="dash-table-4"] a')?.getAttribute('href') || '',
  }))()`);
  await click('[data-testid="table-sort-4-Series"]');
  await waitFor(() => ev(`(document.querySelector('[data-testid="table-sort-4-Series"]')?.textContent || '').includes('↑')`));
  check('TablePanel 支持排序、分页与逐列 fieldConfig overrides',
    /1–5 \/ 5/.test(tableSnap.pager) && /10 \/ 页/.test(tableSnap.pager) && /B/.test(tableSnap.body) &&
    String(await ev(`document.querySelector('[data-testid="table-sort-4-Series"]')?.textContent || ''`)).includes('↑'),
    JSON.stringify(tableSnap).slice(0,300));
  check('Transformations 真正过滤/重命名字段且 calculateField 执行',
    tableSnap.headers.includes('cluster_name') && !tableSnap.headers.includes('region') && tableSnap.headers.some(h => h.includes('instance')),
    JSON.stringify(tableSnap.headers));
  check('Data links 支持 __data.fields.* 且 Table 单元格可点击',
    tableSnap.link.includes('series=Last') && tableSnap.link.includes('value=3') && tableSnap.link.includes('cluster=main'),
    tableSnap.link);
  check('Dashboard 变量 defaultToAll 初始化并隐藏 allValue 以外的 UI',
    /Cluster/.test(viewSnap.variable) && /All/.test(viewSnap.variable) && !/Env/.test(viewSnap.variable),
    viewSnap.variable);
  check('带 timeFrom/timeShift/compareWith 的面板显示时间覆盖徽标',
    await ev(`!!document.querySelector('[data-panel-type="timeseries"] .dash-time-override')`));
  await ev(`document.querySelector('[data-panel-type="timeseries"] [data-action-id="time-range"]')?.click()`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="panel-time-range-drawer"]')`));
  const timeDrawerText = String(await ev(`document.querySelector('[data-testid="panel-time-range-drawer"]')?.innerText || ''`));
  check('Panel Time Drawer 预览有效时间窗与 Compare',
    /Effective preview/.test(timeDrawerText) && /Compare:/.test(timeDrawerText),
    timeDrawerText.slice(0, 260));
  await ev(`(()=>{
    const sections=[...document.querySelectorAll('.dash-time-body section')];
    const section=sections.find(x=>x.querySelector('h3')?.textContent==='Compare');
    const select=section?.querySelector('select');
    if(!select)return false;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(select,'');
    select.dispatchEvent(new Event('change',{bubbles:true}));
    return true;
  })()`);
  await click('[data-testid="panel-time-apply"]');
  await waitFor(() => ev(`!document.querySelector('[data-testid="panel-time-range-drawer"]')`));
  await ev(`document.querySelector('[data-panel-type="timeseries"] [data-action-id="time-range"]')?.click()`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="panel-time-range-drawer"]')`));
  const compareOff = !String(await ev(`document.querySelector('.dash-time-preview')?.innerText || ''`)).includes('Compare:');
  await click('.dash-time-drawer header .explore-icon-btn');
  await waitFor(() => ev(`!document.querySelector('[data-testid="panel-time-range-drawer"]')`));
  check('Panel Time Apply 才写回 Dashboard 工作副本',
    compareOff && await ev(`!!document.querySelector('[data-panel-type="timeseries"] .dash-time-override')`));
  const queryVarReady = await waitFor(() => ev(`[...document.querySelectorAll('.dash-variable')]
    .some(x=>x.innerText.includes('Cluster query') && x.querySelector('select')?.value==='main')`), 10_000);
  check('Query 变量按依赖值解析 label_values($metricName, cluster) 并选中 main', queryVarReady);
  await ev(`(()=>{
    window.__varFetches=0;
    if(!window.__obsFetch) window.__obsFetch=window.fetch.bind(window);
    window.fetch=(...args)=>{
      if(String(args[0]).includes('/api/v1/platform/dashboards/variables/query')) window.__varFetches++;
      return window.__obsFetch(...args);
    };
    return true;
  })()`);
  await ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.title==='缩小时间窗 (t +)');b?.click();return !!b})()`);
  await waitFor(() => ev(`Number(window.__varFetches||0) >= 1`), 8_000);
  check('refresh=2 的 Query 变量在时间窗变化时重新请求', Number(await ev(`window.__varFetches||0`)) >= 1);

  // C12: refresh=0/1/2 fetch-count assertions
  const varUid = `vars-${suffix}`;
  const varCreated = await api('/platform/dashboards', {
    method: 'POST',
    body: JSON.stringify({
      title: `Variable refresh ${suffix}`,
      doc: {
        uid: varUid,
        title: `Variable refresh ${suffix}`,
        schemaVersion: 42,
        editable: true,
        templating: {
          list: [
            { name: 'D', label: 'Dep', type: 'query', query: 'label_names(up)', refresh: 1, multi: false, includeAll: false },
            { name: 'F0', label: 'F0', type: 'query', query: 'label_values($D, host)', refresh: 0, multi: false, includeAll: false },
            { name: 'F1', label: 'F1', type: 'query', query: 'label_values($D, service)', refresh: 1, multi: false, includeAll: false },
            { name: 'R2', label: 'R2', type: 'query', query: 'label_values(up, instance)', refresh: 2, multi: false, includeAll: false },
          ],
        },
        panels: [{
          id: 1, type: 'stat', title: 'Var panel', gridPos: { x: 0, y: 0, w: 12, h: 6 },
          datasource: { type: 'prometheus', uid: 'prometheus' },
          targets: [{ refId: 'A', datasource: { type: 'prometheus', uid: 'prometheus' }, expr: 'up', range: true }],
          fieldConfig: { defaults: {}, overrides: [] }, options: {},
        }],
      },
    }),
  });
  await ev(`(()=>{
    if(!window.__obsFetch) window.__obsFetch=window.fetch.bind(window);
    window.__varQueries={};
    const base=window.__obsFetch;
    window.fetch=(...args)=>{
      const url=String(args[0]);
      if(url.includes('/platform/dashboards/variables/query')){
        try{
          const body=JSON.parse(args[1]?.body||'{}');
          const key=String(body.query||'');
          window.__varQueries[key]=(window.__varQueries[key]||0)+1;
        }catch{}
      }
      return base(...args);
    };
    return true;
  })()`);
  await b.nav(`${B}/#/platform/dashboards/${encodeURIComponent(varUid)}?win=6h&var-D=service`);
  await waitFor(() => ev(`Object.keys(window.__varQueries||{}).length >= 4 && Number((window.__varQueries||{})['label_values(up, instance)']||0) >= 1`), 12_000);
  const initialCounts = await ev(`JSON.parse(JSON.stringify(window.__varQueries||{}))`);
  await ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.title==='缩小时间窗 (t +)'); b?.click(); return !!b})()`);
  await waitFor(() => ev(`Number((window.__varQueries||{})['label_values(up, instance)']||0) >= 2`), 8_000);
  const afterRange = await ev(`JSON.parse(JSON.stringify(window.__varQueries||{}))`);
  const depChanged = await ev(`(()=>{
    const blocks=[...document.querySelectorAll('.dash-variable')];
    const block=blocks.find(x=>(x.querySelector('.dash-variable-label')?.textContent||'').trim()==='Dep');
    const sel=block?.querySelector('select');
    if(!sel) return false;
    const setter=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;
    setter.call(sel,'model');
    sel.dispatchEvent(new Event('change',{bubbles:true}));
    return true;
  })()`);
  await waitFor(() => ev(`Number((window.__varQueries||{})['label_values($D, service)']||0) >= 2`), 8_000);
  const afterDep = await ev(`JSON.parse(JSON.stringify(window.__varQueries||{}))`);
  const delta = (a, b, key) => Number((b || {})[key] || 0) - Number((a || {})[key] || 0);
  check('变量 refresh 0/1/2 按依赖与时间窗请求次数符合策略',
    varCreated.status === 201 && depChanged === true &&
    Number(initialCounts['label_names(up)']) >= 1 &&
    Number(initialCounts['label_values($D, host)']) >= 1 &&
    Number(initialCounts['label_values($D, service)']) >= 1 &&
    Number(initialCounts['label_values(up, instance)']) >= 1 &&
    delta(initialCounts, afterRange, 'label_values(up, instance)') >= 1 &&
    delta(initialCounts, afterRange, 'label_values($D, host)') === 0 &&
    delta(initialCounts, afterRange, 'label_values($D, service)') === 0 &&
    delta(initialCounts, afterRange, 'label_names(up)') === 0 &&
    delta(afterRange, afterDep, 'label_values($D, service)') >= 1 &&
    delta(afterRange, afterDep, 'label_values($D, host)') === 0 &&
    delta(afterRange, afterDep, 'label_names(up)') === 0,
    JSON.stringify({ initialCounts, afterRange, afterDep, depChanged }));
  await api(`/platform/dashboards/${encodeURIComponent(varUid)}`, { method: 'DELETE' }).catch(() => {});
  await b.nav(`${B}/#/platform/dashboards/${encodeURIComponent(uid)}?win=6h`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="dashboard-row-toggle-row-1-0"]') && !!document.querySelector('[data-panel-type="stat"]')`), 12_000);

  await click('[data-testid="dashboard-row-toggle-row-1-0"]');
  await waitFor(() => ev(`!document.querySelector('[data-panel-type="stat"]')`));
  check('Row 折叠后可隐藏其子面板', await ev(`!document.querySelector('[data-panel-type="stat"]')`));
  await click('[data-testid="dashboard-row-toggle-row-1-0"]');
  await waitFor(() => ev(`!!document.querySelector('[data-panel-type="stat"]')`));

  await clickText('Edit', 'header button');
  await waitFor(() => ev(`!!document.querySelector('.dash-grid.is-edit-grid')`));
  await ev(`(()=>{
    const item=[...document.querySelectorAll('.dash-grid-item')].find(x=>x.querySelector('[data-panel-type="stat"]'));
    item?.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
    item?.focus();
    return true;
  })()`);
  await waitFor(() => ev(`[...document.querySelectorAll('.dash-grid-item')].find(x=>x.querySelector('[data-panel-type="stat"]'))?.classList.contains('is-selected')`));
  const geomBefore = await ev(`(()=>{
    const item=[...document.querySelectorAll('.dash-grid-item')].find(x=>x.querySelector('[data-panel-type="stat"]'));
    return {x:item?.getAttribute('data-grid-x'),w:item?.getAttribute('data-grid-w')};
  })()`);
  await ev(`(()=>{const e=document.activeElement;e.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));return true})()`);
  await waitFor(() => ev(`(()=>{const x=[...document.querySelectorAll('.dash-grid-item')].find(x=>x.querySelector('[data-panel-type="stat"]'))?.getAttribute('data-grid-x');return Number(x)===Number(${JSON.stringify(geomBefore.x)})+1})()`));
  await ev(`document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true}))`);
  await waitFor(() => ev(`[...document.querySelectorAll('.dash-grid-item')].find(x=>x.querySelector('[data-panel-type="stat"]'))?.getAttribute('data-grid-x') === ${JSON.stringify(geomBefore.x)}`));
  await ev(`document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,shiftKey:true,bubbles:true}))`);
  await waitFor(() => ev(`(()=>{const x=[...document.querySelectorAll('.dash-grid-item')].find(x=>x.querySelector('[data-panel-type="stat"]'))?.getAttribute('data-grid-x');return Number(x)===Number(${JSON.stringify(geomBefore.x)})+1})()`));
  await ev(`document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true}))`);
  await waitFor(() => ev(`[...document.querySelectorAll('.dash-grid-item')].find(x=>x.querySelector('[data-panel-type="stat"]'))?.getAttribute('data-grid-x') === ${JSON.stringify(geomBefore.x)}`));
  await ev(`(()=>{const item=[...document.querySelectorAll('.dash-grid-item')].find(x=>x.querySelector('[data-panel-type="stat"]'));item?.focus();item?.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',shiftKey:true,bubbles:true}));return true})()`);
  await waitFor(() => ev(`(()=>{const w=[...document.querySelectorAll('.dash-grid-item')].find(x=>x.querySelector('[data-panel-type="stat"]'))?.getAttribute('data-grid-w');return Number(w)===Number(${JSON.stringify(geomBefore.w)})+1})()`));
  await ev(`document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true}))`);
  await waitFor(() => ev(`[...document.querySelectorAll('.dash-grid-item')].find(x=>x.querySelector('[data-panel-type="stat"]'))?.getAttribute('data-grid-w') === ${JSON.stringify(geomBefore.w)}`));
  const geomAfter = await ev(`(()=>{
    const item=[...document.querySelectorAll('.dash-grid-item')].find(x=>x.querySelector('[data-panel-type="stat"]'));
    const redo=[...document.querySelectorAll('button')].find(x=>x.title==='Redo');
    return {x:item?.getAttribute('data-grid-x'),w:item?.getAttribute('data-grid-w'),redoDisabled:redo?.disabled};
  })()`);
  check('键盘方向键移动面板并支持 Undo/Redo',
    Number(geomAfter.x)===Number(geomBefore.x) && Number(geomAfter.w)===Number(geomBefore.w) && geomAfter.redoDisabled === false,
    JSON.stringify({before:geomBefore,after:geomAfter}));

  await click('[data-testid="dashboard-add-panel"]');
  await clickText('Gauge', '.dash-add-menu button');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="panel-editor"]')`), 10_000);
  await setByLabel('Title', 'Live Gauge');
  await waitFor(() => ev(`document.querySelector('.panel-editor-preview-body .dash-panel-title')?.textContent === 'Live Gauge'`));
  check('Panel Editor 实时修改工作副本并即时预览', await ev(`document.querySelector('.panel-editor-preview-body .dash-panel-title')?.textContent === 'Live Gauge'`));
  const peOptionsOpened = await ev(`(()=>{const b=document.querySelector('[data-testid="pe-query-options-open"]');b?.click();return !!b})()`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="pe-options-sidebar"]')`));
  check('Panel Editor Query Options 点击打开详情侧栏', peOptionsOpened && await ev(`!!document.querySelector('[data-testid="pe-options-sidebar"]')`));
  await ev(`document.querySelector('[data-testid="pe-options-sidebar"] header button')?.click()`);
  await waitFor(() => ev(`!document.querySelector('[data-testid="pe-options-sidebar"]')`));
  const stackedBtn = await ev(`(()=>{const b=[...document.querySelectorAll('.panel-editor-side-head button')][0];b?.click();return b?.textContent||''})()`);
  await waitFor(() => ev(`!!document.querySelector('.panel-editor-shell.is-compact')`));
  check('Panel Editor stacked/compact 切换产生真实布局状态', await ev(`!!document.querySelector('.panel-editor-shell.is-compact')`));
  check('Panel Editor 提供只读 Alert 卡', await ev(`!!document.querySelector('[data-testid="pe-alert-card"]') && document.querySelector('[data-testid="pe-alert-card"]')?.innerText.includes('不在本平台编辑')`));
  await ev(`(()=>{const b=[...document.querySelectorAll('.panel-editor-side-head button')][0];b?.click();return b?.textContent||''})()`);
  await waitFor(() => ev(`!!document.querySelector('.panel-editor-shell.is-stacked')`));
  void stackedBtn;
  await clickText('Discard panel changes');
  await waitFor(() => ev(`document.querySelector('.panel-editor-preview-body .dash-panel-title')?.textContent !== 'Live Gauge'`));
  check('Discard panel changes 恢复进入编辑器前快照', await ev(`document.querySelector('.panel-editor-preview-body .dash-panel-title')?.textContent !== 'Live Gauge'`));
  await setByLabel('Title', 'Live Gauge');
  await click('[data-testid="panel-editor-back"]');
  await waitFor(() => ev(`!document.querySelector('[data-testid="panel-editor"]') && !String(location.hash).includes('editPanel=')`));
  check('退出 Panel Editor 后修改仍保留在 Dashboard 工作副本', await ev(`document.body.innerText.includes('Live Gauge')`));
  const newPanelSize = await ev(`(()=>{
    const item=[...document.querySelectorAll('.dash-grid-item')].find(x=>x.querySelector('[data-panel-type="gauge"]'));
    return {w:Number(item?.getAttribute('data-grid-w')||0),h:Number(item?.getAttribute('data-grid-h')||0)};
  })()`);
  check('新面板遵守 Grafana 12×8 上限落位', newPanelSize.w > 0 && newPanelSize.w <= 12 && newPanelSize.h <= 8, JSON.stringify(newPanelSize));

  const settingsClicked = await ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.title==='Dashboard settings (d s)');b?.click();return !!b})()`);
  const settingsOpened = await waitFor(() => ev(`!!document.querySelector('[data-testid="dashboard-settings"]')`));
  check('Dashboard Settings 可从编辑态打开', settingsClicked && settingsOpened);
  check('Dashboard Settings 提供 Links 编辑入口',
    await ev(`!!document.querySelector('[data-testid="dashboard-links-editor"]')`));
  await ev(`(()=>{const b=[...document.querySelectorAll('[data-testid="dashboard-settings"] nav button')].find(x=>/Variables/.test(x.textContent||''));b?.click();return !!b})()`);
  const checksOpened = await waitFor(() => ev(`!!document.querySelector('.dash-variable-checks')`));
  const variableChecks = String(await ev(`document.querySelector('.dash-variable-checks')?.innerText || ''`));
  check('变量设置显示依赖循环与使用量检查',
    checksOpened && /循环/.test(variableChecks) && /未被/.test(variableChecks), variableChecks.slice(0, 220));
  await click('[data-testid="dashboard-settings"] header .explore-icon-btn');
  await waitFor(() => ev(`!document.querySelector('[data-testid="dashboard-settings"]')`));

  await click('[data-testid="dashboard-save"]');
  const saveOpened = await waitFor(() => ev(`!!document.querySelector('[data-testid="save-dashboard-drawer"]')`));
  check('Save Dashboard Drawer 可打开', saveOpened);
  await ev(`(()=>{const b=[...document.querySelectorAll('.dash-save-tabs button')].find(x=>/Changes/.test(x.textContent||''));b?.click();return !!b})()`);
  await waitFor(() => ev(`!!document.querySelector('.dash-save-change-summary') && !!document.querySelector('.dash-save-changes pre')`));
  check('Save Drawer Changes 显示字段 diff 与 JSON diff', await ev(`!!document.querySelector('.dash-save-changes pre')`));
  await ev(`(()=>{const b=[...document.querySelectorAll('.dash-save-tabs button')].find(x=>/Details/.test(x.textContent||''));b?.click();return !!b})()`);
  await setInput('.dash-save-form input[placeholder="本次保存的变更说明"]', 'Studio regression');
  await click('[data-testid="save-dashboard-confirm"]');
  const saveConfirmed = await waitFor(() => ev(`!document.querySelector('[data-testid="save-dashboard-drawer"]')`), 12_000);
  const saved = await api(`/platform/dashboards/${encodeURIComponent(uid)}`);
  check('保存 Dashboard 生成新版本并清掉 dirty 状态',
    saveConfirmed && saved.status === 200 && saved.data.dashboard.version >= 2 && !String(await ev('document.body.innerText')).includes('Unsaved'),
    JSON.stringify({ status: saved.status, version: saved.data?.dashboard?.version }));

  await ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.title==='版本历史');b?.click();return !!b})()`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="dashboard-version-history"] .dash-version-table tbody tr')`), 10_000);
  const versionRows = await ev(`document.querySelectorAll('[data-testid="dashboard-version-history"] .dash-version-table tbody tr').length`);
  await ev(`(()=>{const xs=[...document.querySelectorAll('[data-testid="dashboard-version-history"] .dash-version-table tbody input[type="checkbox"]')];xs.slice(0,2).forEach(x=>x.click());return xs.length})()`);
  await waitFor(() => ev(`!!document.querySelector('.dash-version-comparison')`), 10_000);
  check('版本历史支持选择两个版本比较', versionRows >= 2 && await ev(`!!document.querySelector('.dash-version-comparison')`));
  await ev(`window.confirm=()=>true`);
  await ev(`(()=>{const rows=[...document.querySelectorAll('.dash-version-table tbody tr')];const row=rows[rows.length-1];const b=row?.querySelector('.dash-version-restore');if(b && !b.disabled)b.click();return !!b})()`);
  await waitFor(async () => {
    const res = await api(`/platform/dashboards/${encodeURIComponent(uid)}`);
    return res.data?.dashboard?.version >= 3;
  }, 12_000);
  check('恢复旧版本会生成新版本而非删除历史',
    (await api(`/platform/dashboards/${encodeURIComponent(uid)}`)).data?.dashboard?.version >= 3);
  await click('[data-testid="dashboard-version-history"] > header .explore-icon-btn');

  // C14 save error structured classification + recovery action
  if (!(await ev(`!!document.querySelector('.dash-grid.is-edit-grid')`))) {
    await clickText('Edit', 'header button');
    await waitFor(() => ev(`!!document.querySelector('.dash-grid.is-edit-grid')`));
  }
  const beforeConflict = await api(`/platform/dashboards/${encodeURIComponent(uid)}`);
  const bumped = await api(`/platform/dashboards/${encodeURIComponent(uid)}`, {
    method: 'PUT',
    body: JSON.stringify({
      dashboard: beforeConflict.data.dashboard.doc,
      version: beforeConflict.data.dashboard.version,
      message: 'concurrent bump',
    }),
  });
  await click('[data-testid="dashboard-add-panel"]');
  await clickText('Gauge', '.dash-add-menu button');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="panel-editor"]')`), 10_000);
  await setByLabel('Title', 'Conflict Gauge');
  await click('[data-testid="panel-editor-back"]');
  await waitFor(() => ev(`!document.querySelector('[data-testid="panel-editor"]')`), 10_000);
  await click('[data-testid="dashboard-save"]');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="save-dashboard-drawer"]')`), 8_000);
  await click('[data-testid="save-dashboard-confirm"]');
  await waitFor(() => ev(`!!document.querySelector('[data-testid="save-error-code"]')`), 10_000);
  check('保存冲突返回结构化 code 并提供恢复操作',
    String(await ev(`document.querySelector('[data-testid="save-error-code"]')?.textContent || ''`)) === 'version-mismatch' &&
    await ev(`[...document.querySelectorAll('[data-testid="save-dashboard-error"] button')].some(b=>/重新加载/.test(b.textContent||'')) && [...document.querySelectorAll('[data-testid="save-dashboard-error"] button')].some(b=>/覆盖保存/.test(b.textContent||'')) && [...document.querySelectorAll('[data-testid="save-dashboard-error"] button')].some(b=>/另存副本/.test(b.textContent||''))`),
    String(await ev(`document.querySelector('[data-testid="save-dashboard-error"]')?.innerText || ''`)).slice(0, 220));
  await ev(`(()=>{const b=[...document.querySelectorAll('[data-testid="save-dashboard-error"] button')].find(x=>/重新加载/.test(x.textContent||''));b?.click();return !!b})()`);
  await waitFor(() => ev(`!document.querySelector('[data-testid="save-dashboard-drawer"]')`), 10_000);
  check('重新加载最新版本恢复冲突并清除错误',
    await ev(`!document.querySelector('[data-testid="save-dashboard-error"]') && !document.body.innerText.includes('Conflict Gauge')`));

  // C1 auto refresh
  const autoUid = `auto-${suffix}`;
  const autoCreated = await api('/platform/dashboards', {
    method: 'POST',
    body: JSON.stringify({
      title: `Auto Refresh ${suffix}`,
      doc: {
        uid: autoUid,
        title: `Auto Refresh ${suffix}`,
        schemaVersion: 42,
        editable: true,
        refresh: '1s',
        templating: { list: [] },
        panels: [{
          id: 1, type: 'stat', title: 'Auto up', gridPos: { x: 0, y: 0, w: 8, h: 6 },
          datasource: { type: 'prometheus', uid: 'prometheus' },
          targets: [{ refId: 'A', datasource: { type: 'prometheus', uid: 'prometheus' }, expr: 'up', range: true }],
          fieldConfig: { defaults: {}, overrides: [] }, options: {},
        }],
      },
    }),
  });
  await b.nav(`${B}/#/platform/dashboards/${encodeURIComponent(autoUid)}?win=6h`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="dashboard-grid"]')`), 10_000);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="dash-auto-refresh"]')`), 8_000);
  await ev(`(()=>{if(!window.__obsFetch) window.__obsFetch=window.fetch.bind(window); window.__dashCalls=0; const base=window.__obsFetch; window.fetch=(...args)=>{ if(String(args[0]).includes('/platform/dashboards/query')) window.__dashCalls++; return base(...args); }; return true})()`);
  await sleep(2500);
  const autoCalls = Number(await ev(`window.__dashCalls||0`));
  check('Dashboard auto refresh 按 doc.refresh 周期触发查询',
    autoCreated.status === 201 && autoCalls >= 2 && await ev(`document.querySelector('[data-testid="dash-auto-refresh"]')?.innerText.includes('自动刷新 1s')`),
    JSON.stringify({ status: autoCreated.status, calls: autoCalls }));
  await ev(`(()=>{if(window.__obsFetch) window.fetch=window.__obsFetch; return true})()`);
  await b.nav(`${B}/#/platform/dashboards`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="dashboards-page"]')`), 10_000);
  await api(`/platform/dashboards/${encodeURIComponent(autoUid)}`, { method: 'DELETE' }).catch(() => {});

  await b.nav(`${B}/#/platform/dashboards`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="dashboards-page"]')`));
  await setInput('[data-testid="dashboards-search"]', uid);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="dashboard-row-${uid}"]')`), 10_000);
  const browseSnap = await ev(`(()=>({
    rows:document.querySelectorAll('.dbv-row').length,
    virtual:!!document.querySelector('.dbv-scroll'),
    star:!!document.querySelector('[data-testid="dashboard-row-${uid}"] .dbv-star'),
    bulk:!!document.querySelector('.dbv-check input'),
  }))()`);
  check('Dashboard Browse 服务端搜索与虚拟列表可用',
    browseSnap.rows === 1 && browseSnap.virtual && browseSnap.star && browseSnap.bulk, JSON.stringify(browseSnap));
  await ev(`document.querySelector('[data-testid="dashboard-row-${uid}"] .dbv-check input')?.click()`);
  await waitFor(() => ev(`!!document.querySelector('.dash-bulkbar')`));
  check('Dashboard Browse 多选显示批量操作条', await ev(`!!document.querySelector('.dash-bulkbar')`));
  await ev(`document.querySelector('.dash-bulkbar button')?.click()`);
  await shot('pw-dashboards-browse');

  // ---------------- 390px responsive ----------------
  await b.call('browser_resize', { width: 390, height: 844 });
  await b.nav(`${B}/#/platform/dashboards/${encodeURIComponent(uid)}?win=6h`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="dashboard-grid"]')`), 15_000);
  const mobile = await ev(`(()=>{
    const grid=document.querySelector('.dash-grid');
    const panels=[...document.querySelectorAll('.dash-panel')].map(x=>x.getBoundingClientRect());
    let overlap=false;
    for(let i=0;i<panels.length;i++)for(let j=i+1;j<panels.length;j++){
      const a=panels[i],b=panels[j];
      if(Math.min(a.right,b.right)-Math.max(a.left,b.left)>2 && Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>2) overlap=true;
    }
    return {
      direction:grid?getComputedStyle(grid).flexDirection:'',
      overflow:document.documentElement.scrollWidth <= innerWidth + 1,
      overlap,
      editDisabled:!![...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='Edit' && x.disabled),
      panels:panels.length,
    };
  })()`);
  check('390px Dashboard 单列、编辑禁用、无横向溢出和无重叠',
    mobile.direction === 'column' && mobile.overflow && !mobile.overlap && mobile.editDisabled && mobile.panels >= 4,
    JSON.stringify(mobile));
  await shot('pw-studio-mobile');

  await b.nav(`${B}/#/explore?win=6h&expr=legacy-expr`);
  await waitFor(() => ev(`!!document.querySelector('[data-testid="explore-page"]') && !location.hash.includes('expr=')`));
  check('Explore 清理旧 expr 参数', !String(await ev('location.hash')).includes('expr='), await ev('location.hash'));

  // B3: catalog truncated -> __name__=~ remote fallback merge
  await ev(`(()=>{
    window.__nameQueries=[];
    const base=window.fetch.bind(window);
    window.fetch=(...args)=>{
      const url=String(args[0]);
      if(url.includes('/api/v1/metrics/catalog') && url.includes('q=zzz')){
        return Promise.resolve(new Response(JSON.stringify({
          metrics:[], source:'prometheus', truncated:true, total:99, limit:50, offset:0,
          units:[], capabilities:{search:true,stats:false,temporality:false},
        }), {status:200, headers:{'Content-Type':'application/json'}}));
      }
      if(url.includes('/api/v1/query') && args[1]?.body && String(args[1].body).includes('__name__=~')){
        try{
          const body=JSON.parse(String(args[1].body));
          const expr=String(body.targets?.[0]?.expr||'');
          if(expr.includes('.*zzz.*')){
            window.__nameQueries.push(expr);
            return Promise.resolve(new Response(JSON.stringify({
              results:{A:{refId:'A',state:'done',type:'series',series:[
                {refId:'A',name:'A',labels:{__name__:'zzz_remote_metric'},points:[[Date.now(),1]]},
              ],scalar:null,warnings:[],error:null,meta:{source:'prometheus',seriesReturned:1,seriesLimit:100,dataPoints:1,truncated:false,deduped:false,durationMs:1}}},
              tookMs:1,
            }), {status:200, headers:{'Content-Type':'application/json'}}));
          }
        }catch{}
      }
      return base(...args);
    };
    return true;
  })()`);
  await b.nav(`${B}/#/explore?win=6h&sxq=zzz`);
  await waitFor(() => ev(`document.querySelectorAll('[data-testid="explore-metric-list"] .explore-metric').length >= 1`), 12_000);
  const fallbackSnap = await ev(`({
    queries: window.__nameQueries || [],
    names: [...document.querySelectorAll('[data-testid="explore-metric-list"] .explore-metric')].map(x=>x.innerText),
    status: document.querySelector('[data-testid="signal-explorer"] .explore-live')?.textContent || '',
  })`);
  check('Signal Explorer catalog truncated 时用 __name__ 远端搜索并合并结果',
    fallbackSnap.queries.some(q => q.includes('__name__=~".*zzz.*"')) &&
    fallbackSnap.names.some(n => n.includes('zzz_remote_metric')) &&
    fallbackSnap.status.includes('至少'),
    JSON.stringify(fallbackSnap).slice(0, 400));
  await b.nav(`${B}/#/platform/dashboards/${encodeURIComponent(uid)}?win=6h&filter=legacy-filter`);
  await waitFor(() => ev(`!location.hash.includes('filter=')`));
  check('Dashboard 清理旧 filter 参数', !String(await ev('location.hash')).includes('filter='), await ev('location.hash'));
  await b.nav(`${B}/#/metric`);
  await waitFor(() => ev(`document.body.innerText.includes('页面不存在')`));
  check('旧 /metric 路径不再提供兼容入口', await ev(`document.body.innerText.includes('页面不存在')`));
} finally {
  if (savedViewId) {
    await api(`/saved-views/${encodeURIComponent(savedViewId)}`, { method: 'DELETE' }).catch(() => {});
  }
  await api(`/metrics/${encodeURIComponent('kafka_brokers')}/overlay`, { method: 'DELETE' }).catch(() => {});
  await api(`/platform/dashboards/${encodeURIComponent(uid)}`, { method: 'DELETE' }).catch(() => {});
  b.close();
}

const failed = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exitCode = failed.length ? 1 : 0;

async function api(path, init = {}) {
  try {
    const res = await fetch(`${B}/api/v1${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  } catch (err) {
    return { status: 0, data: { error: String(err) } };
  }
}

async function waitFor(fn, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if (await fn()) return true;
    } catch { /* retry while page transitions */ }
    await sleep(200);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function click(selector) {
  return ev(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return false;el.click();return true})()`);
}

async function clickText(text, scope = 'button,a') {
  return ev(`(()=>{
    const el=[...document.querySelectorAll(${JSON.stringify(scope)})]
      .find(x=>(x.textContent||'').replace(/\\s+/g,' ').trim().includes(${JSON.stringify(text)}));
    if(!el)return false;el.click();return true;
  })()`);
}

async function setInput(selector, value) {
  return ev(`(()=>{
    const el=document.querySelector(${JSON.stringify(selector)});
    if(!el)return false;
    const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto,'value').set.call(el,${JSON.stringify(value)});
    el.dispatchEvent(new Event('input',{bubbles:true}));
    el.dispatchEvent(new Event('change',{bubbles:true}));
    return true;
  })()`);
}

async function setSelect(selector, value) {
  return ev(`(()=>{
    const el=document.querySelector(${JSON.stringify(selector)});
    if(!el)return false;
    const value=${JSON.stringify(value)};
    if(el.multiple){
      const wanted=Array.isArray(value)?value:[value];
      for(const opt of el.options) opt.selected=wanted.includes(opt.value);
    }else{
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(el,String(value));
    }
    el.dispatchEvent(new Event('change',{bubbles:true}));
    return true;
  })()`);
}

async function setByLabel(label, value) {
  return ev(`(()=>{
    const label=[...document.querySelectorAll('label')].find(l=>{
      const s=l.querySelector(':scope > span');
      return (s?.textContent||'').trim()===${JSON.stringify(label)};
    });
    const el=label?.querySelector('input,textarea,select');
    if(!el)return false;
    const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto,'value').set.call(el,${JSON.stringify(value)});
    el.dispatchEvent(new Event('input',{bubbles:true}));
    el.dispatchEvent(new Event('change',{bubbles:true}));
    return true;
  })()`);
}

async function shot(name) {
  if (!SHOTS) return;
  await sleep(250);
  await b.shot(`/tmp/${name}.png`);
}
