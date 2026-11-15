import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 前端只依赖 DataSource 接口；接真实后端时把 /api /prom /logs 代理过去即可。
export default defineConfig({
  plugins: [react()],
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
  build: { outDir: 'server/web/ui', emptyOutDir: false, sourcemap: false },
});
