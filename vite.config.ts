import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

// 构建戳：界面上能看到当前 bundle 的版本，避免“我明明修了但你看的是旧 tab”这种扯皮。
// 与服务端的 ui/build.txt 共用同一个字符串，否则“版本不一致”会误报。
function buildId() {
  try {
    const f = 'server/web/ui/build.txt';
    if (existsSync(f)) {
      const v = readFileSync(f, 'utf8').trim();
      if (v) return v;
    }
  } catch { /* ignore */ }
  let sha = 'dev';
  try { sha = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* ignore */ }
  return `${sha}-${new Date().toISOString().slice(5, 16).replace('T', ' ')}`;
}

// 前端只依赖 DataSource 接口；接真实后端时把 /api /prom /logs 代理过去即可。
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@obs/ui': fileURLToPath(new URL('./packages/ui/index.ts', import.meta.url)),
      '@obs/data': fileURLToPath(new URL('./packages/data/index.ts', import.meta.url)),
      '@obs/charts': fileURLToPath(new URL('./packages/charts/index.ts', import.meta.url)),
      '@obs/format': fileURLToPath(new URL('./packages/format/index.ts', import.meta.url)),
    },
  },
  base: './',
  server: {
    port: 5273,
    strictPort: false,
    proxy: {
      '/api/v1': { target: 'http://127.0.0.1:18700', changeOrigin: true },
    },
    // 后端就绪后逐条打开（当前全部走 mock，所以注释掉）：
    // proxy: {
    //   '/api/prom':    { target: 'http://prom.internal:9090', changeOrigin: true, rewrite: p => p.replace(/^\/api\/prom/, '') },
    //   '/api/sw':      { target: 'http://skywalking-oap.internal:12800', changeOrigin: true, rewrite: p => p.replace(/^\/api\/sw/, '') },
    //   '/api/doris':   { target: 'http://doris.internal:9030', changeOrigin: true },
    //   '/api/es':      { target: 'http://es.internal:9200', changeOrigin: true },
    // },
  },
  define: { __BUILD_ID__: JSON.stringify(buildId()) },
  build: { outDir: 'server/web/ui', emptyOutDir: false, sourcemap: false },
});
