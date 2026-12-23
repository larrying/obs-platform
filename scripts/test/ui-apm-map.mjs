// APM 服务地图回归：/apm/service-map 图/筛选/URL 深链/错误空态。
import { start } from '../pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start(); const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = []; const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const open = async (path, wait = 1800) => { await b.nav(`${B}/?t=${Date.now()}#${path}`); await sleep(wait); };
const poll = async (fn, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(250); } return false; };

await open('/apm/service-map');
await poll(async () => (await b.ev(`document.body.innerText.includes('服务地图') && (!!document.querySelector('.empty') || document.querySelectorAll('.tbl tbody tr').length > 0)`)));
const page = await b.ev(`({title:document.querySelector('.ph-title, .sg-title')?.innerText||'', rows:document.querySelectorAll('.tbl tbody tr').length, empty:!!document.querySelector('.empty'), hash:location.hash})`);
chk('服务地图位于 /apm/service-map 且渲染图或可操作空态', /#\/apm\/service-map/.test(page.hash) && (page.rows > 0 || page.empty), JSON.stringify(page));
const mapApi = await b.ev(`fetch('${B}/api/v1/apm/service-map/query',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({from:'6h'})}).then(r=>r.json())`);
const note = await b.ev(`({body:document.body.innerText, degradedBanner:!!document.querySelector('[data-testid="service-map-degraded"]'), cardSub:document.querySelector('.card .sub, .card-title')?.innerText||''})`);
chk('服务地图 API 明确 degraded/note 字段且 UI 呈现降级说明',
  typeof mapApi.degraded === 'boolean' && typeof mapApi.note === 'string' &&
  (mapApi.degraded ? /降级|回退/.test(note.body) || note.degradedBanner : /rollup|调用关系|服务地图/.test(note.body)),
  JSON.stringify({ degraded: mapApi.degraded, note: mapApi.note, banner: note.degradedBanner }).slice(0, 260));

// 搜索写 URL，刷新后还原
if (page.rows > 0) {
  const q = await b.ev(`(()=>{const el=document.querySelector('input[placeholder*="搜索"], input[aria-label*="搜索"], .queryrow input.input');if(!el)return null;const set=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;set.call(el,'ticket');el.dispatchEvent(new Event('input',{bubbles:true}));return el.getAttribute('placeholder')||el.getAttribute('aria-label')||'input';})()`);
  await sleep(700);
  const h = String(await b.ev('location.hash'));
  chk('服务地图搜索/筛选写 URL', q !== null && /q=ticket/.test(decodeURIComponent(h)) || /q=ticket/.test(h), `${q} :: ${h}`);
  // 选中节点或边写 URL
  await b.ev(`document.querySelector('.tbl tbody tr')?.click()`); await sleep(600);
  const h2 = String(await b.ev('location.hash'));
  chk('选中节点写入 URL 深链', /node=/.test(decodeURIComponent(h2)), h2);
  await open('/apm/service-map?q=ticket'); await sleep(900);
  const restored = await b.ev(`({val:document.querySelector('input[placeholder*="搜索"], input[aria-label*="搜索"], .queryrow input.input')?.value||'', hash:location.hash})`);
  chk('服务地图 URL 深链可还原搜索', restored.val.includes('ticket') || decodeURIComponent(restored.hash).includes('q=ticket'), JSON.stringify(restored));
} else {
  chk('服务地图空态给下一步操作', (await b.ev(`[...document.querySelectorAll('.empty button')].length`)) >= 1);
}

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length ? 1 : 0);
