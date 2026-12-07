/**
 * 「只改地址即生效」验收（ui-sources-swap.mjs）
 *
 * 目的：证明上生产时**不需要改代码**，只要把 OBS_LOG_API / OBS_PROM_URL 指向真实服务。
 *
 * 做法：
 *   1. 起两个 obs-v1 日志 mock（:19080 数据集 A、:19081 数据集 B），数据量与取值都不同；
 *   2. 用**同一个二进制**起两个 app 实例，唯一差别是 OBS_LOG_API（以及 SQLite 路径）；
 *   3. 断言：两个实例的日志页命中数/分面计数分别等于各自 mock 的 total；
 *   4. 断言：接口层 /api/v1/query 的 scalar 也等于各自 mock 的 total（页面数字来自接口）；
 *   5. 关闭实例与 mock（只关自己拉起的进程）。
 *
 * 为什么值得单独一个套件：日志源的地址是可配置项，如果哪天有人把 fixture 又接回默认路径，
 * 或者适配器偷偷缓存了第一个地址，这里会立刻红。
 */
import { spawn, spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { start } from '../pwlib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PORT_A = 19080;
const PORT_B = 19081;
const APP_A = 18745;
const APP_B = 18746;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const res = [];
const chk = (name, ok, detail = '') => {
  res.push([name, ok]);
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  · ' + detail));
};

const children = [];
const portOpen = (port) =>
  new Promise((resolve) => {
    const s = connect({ host: '127.0.0.1', port });
    s.setTimeout(500);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
    s.once('timeout', () => { s.destroy(); resolve(false); });
  });

async function waitHttp(url, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch { /* 还没起来 */ }
    await sleep(300);
  }
  return false;
}

function startMock(port, dataset) {
  // 数据集写在**启动参数**里（而不是请求参数）：两个实例各自代表一套数据源，
  // 我们改的只有 OBS_LOG_API 地址，请求本身完全一样。
  const p = spawn('python3', ['scripts/mock/logs.py', '--port', String(port), '--dataset', dataset], {
    cwd: ROOT, stdio: 'ignore', detached: true,
  });
  children.push(p);
  return p;
}

function startApp(port, logApi, dataDir, otlpPort, grpcPort) {
  mkdirSync(dataDir, { recursive: true });
  // 注意：`--otlp-addr=`（空串）不会禁用监听，会退回默认 :4317 并与已有实例冲突。
  // 所以这里给每个实例显式分配独立端口。
  const p = spawn('./bin/obs', [`--addr=:${port}`, `--otlp-addr=:${otlpPort}`, `--grpc-addr=:${grpcPort}`], {
    cwd: ROOT,
    stdio: 'ignore',
    detached: true,
    env: {
      ...process.env,
      OBS_LOGSTORE: 'internal',
      OBS_LOG_API: logApi,
      OBS_SQLITE_PATH: path.join(dataDir, 'obs.db'),
      GOMEMLIMIT: '400MiB',
      GOGC: '80',
    },
  });
  children.push(p);
  return p;
}

async function total(logApi, from, to) {
  const r = await fetch(`${logApi}/v1/logs?from_ms=${from}&to_ms=${to}&limit=1`);
  const d = await r.json();
  return d.total;
}

function cleanup() {
  for (const p of children) {
    try { process.kill(-p.pid, 'SIGKILL'); } catch { /* 已退出 */ }
  }
  for (const port of [PORT_A, PORT_B, APP_A, APP_B, 14390, 14391, 14392, 14393]) {
    spawnSync('fuser', ['-k', `${port}/tcp`], { stdio: 'ignore' });
  }
}
process.on('exit', cleanup);

// ---------------------------------------------------------------------------
// 环境
// ---------------------------------------------------------------------------
for (const port of [PORT_A, PORT_B, APP_A, APP_B, 14390, 14391, 14392, 14393]) {
  spawnSync('fuser', ['-k', `${port}/tcp`], { stdio: 'ignore' });
}
await sleep(500);

// 端口刚被 fuser 杀掉时可能还在 TIME_WAIT：先等端口真的关闭，再起，
// 起不来就重试一次（这类环境抖动不该被当成产品失败）。
async function waitClosed(port, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!(await portOpen(port))) return true;
    await sleep(200);
  }
  return false;
}
async function ensureMock(port, dataset) {
  await waitClosed(port);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await portOpen(port)) {
      if (await waitHttp(`http://127.0.0.1:${port}/health`, 3000)) return true;
      spawnSync('fuser', ['-k', `${port}/tcp`], { stdio: 'ignore' });
      await waitClosed(port);
      continue;
    }
    startMock(port, dataset);
    if (await waitHttp(`http://127.0.0.1:${port}/health`, 8000)) return true;
    spawnSync('fuser', ['-k', `${port}/tcp`], { stdio: 'ignore' });
    await waitClosed(port);
  }
  return false;
}
const mockA = await ensureMock(PORT_A, 'A');
const mockB = await ensureMock(PORT_B, 'B');
chk('两个 obs-v1 日志源已就绪（A:19080 / B:19081）', mockA && mockB, `A=${mockA} B=${mockB}`);
if (!mockA || !mockB) {
  console.log('\n0/0 passed');
  process.exit(1);
}

startApp(APP_A, `http://127.0.0.1:${PORT_A}`, '/tmp/swap-a', 14390, 14391);
startApp(APP_B, `http://127.0.0.1:${PORT_B}`, '/tmp/swap-b', 14392, 14393);
const appA = await waitHttp(`http://127.0.0.1:${APP_A}/healthz`);
const appB = await waitHttp(`http://127.0.0.1:${APP_B}/healthz`);
chk('同一个二进制起两个实例，唯一差别是 OBS_LOG_API', appA && appB, `A=${appA} B=${appB}`);
if (!appA || !appB) {
  console.log(`\n${res.filter(([, ok]) => ok).length}/${res.length} passed`);
  process.exit(1);
}

// 窗口对齐到分钟，两个实例用同一窗口
const now = Math.floor(Date.now() / 60000) * 60000;
const from = now - 3600_000;
const to = now;

// 每个 mock 的 total 必须不同，否则这套验收没有意义
const totalA = await total(`http://127.0.0.1:${PORT_A}`, from, to);
const totalB = await total(`http://127.0.0.1:${PORT_B}`, from, to);
chk('两个日志源的数据量不同（否则无法证明换了地址）', totalA !== totalB, `A=${totalA} B=${totalB}`);

async function appScalar(port) {
  const r = await fetch(`http://127.0.0.1:${port}/api/v1/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ signal: 'logs', from, to }),
  });
  const d = await r.json();
  return d.value;
}

const scalarA = await appScalar(APP_A);
const scalarB = await appScalar(APP_B);
chk('实例 A 的命中数 = 源 A 的 total', scalarA === totalA, `${scalarA} / ${totalA}`);
chk('实例 B 的命中数 = 源 B 的 total', scalarB === totalB, `${scalarB} / ${totalB}`);

async function facetsTotal(port) {
  const r = await fetch(`http://127.0.0.1:${port}/api/v1/facets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ signal: 'logs', from, to, fields: ['severity'], limit: 3 }),
  });
  const d = await r.json();
  const f = (d.fields || [])[0] || { values: [], otherCount: 0 };
  return f.values.reduce((a, v) => a + v.count, 0) + (f.otherCount || 0);
}
chk('facets 分组合计 = 命中数（A）', (await facetsTotal(APP_A)) === totalA, '');
chk('facets 分组合计 = 命中数（B）', (await facetsTotal(APP_B)) === totalB, '');

// ---------------------------------------------------------------------------
// 页面：同一个 UI 产物，数字随地址变化
// ---------------------------------------------------------------------------
const b = await start();
await b.call('browser_resize', { width: 1440, height: 900 });

async function pageHit(port) {
  await b.nav(`http://127.0.0.1:${port}/?t=${Date.now()}#/logs?panel=list&from=${from}&to=${to}`);
  for (let i = 0; i < 40; i++) {
    const txt = await b.ev(`document.querySelector('[data-testid="logs-hit-count"]')?.innerText || ''`);
    if (typeof txt === 'string' && /\\d/.test(txt)) return txt;
    await sleep(400);
  }
  return '';
}

const hitA = await pageHit(APP_A);
const hitB = await pageHit(APP_B);
const num = (s) => {
  const m = String(s).match(/[\d,]+/);
  return m ? Number(m[0].replace(/,/g, '')) : -1;
};
// 页面命中数 = min(total, ROW_LIMIT=500)，所以用 min 比较
chk('页面 A 的命中数与源 A 一致（上限 500）', num(hitA) === Math.min(totalA, 500), `${hitA} / total ${totalA}`);
chk('页面 B 的命中数与源 B 一致（上限 500）', num(hitB) === Math.min(totalB, 500), `${hitB} / total ${totalB}`);

const consoleRes = await b.call('browser_console_messages', { level: 'error' });
const errs = String(consoleRes.text || '')
  .split('\n')
  .filter((l) => /\[ERROR\]/.test(l) && !/favicon\.ico/.test(l))
  .filter((l) => !(/status of 400/.test(l) && /\/api\/v1\/(query|facets)/.test(l)));
chk('两个实例页面均无运行时错误', errs.length === 0, JSON.stringify(errs.slice(0, 2)));

b.close();
const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
process.exit(bad.length ? 1 : 0);
