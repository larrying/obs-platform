// 共用：Playwright MCP（stdio）驱动
import { spawn } from 'node:child_process';
export async function start() {
  // detached：让 playwright-mcp 与它拉起的 Chromium 处于同一个独立进程组，
  // 结束时按进程组回收，避免只杀 MCP 留下孤儿 Chromium（单个可达 ~1GB）。
  const p = spawn('playwright-mcp', ['--headless','--no-sandbox','--isolated','--executable-path','/usr/bin/chromium-browser','--output-dir','/tmp/pw-mcp','--ignore-https-errors'], { stdio: ['pipe','pipe','pipe'], detached: true });
  let buf=''; const waiters=new Map(); let id=0; const logs=[];
  p.stdout.on('data', d=>{ buf+=d.toString(); let i; while((i=buf.indexOf('\n'))>=0){ const line=buf.slice(0,i).trim(); buf=buf.slice(i+1); if(!line) continue; try{ const m=JSON.parse(line); if(m.id&&waiters.has(m.id)){ waiters.get(m.id)(m); waiters.delete(m.id);} }catch{} } });
  p.stderr.on('data', d=>logs.push(String(d)));
  const rpc=(method,params)=>new Promise(res=>{ const i=++id; waiters.set(i,res); p.stdin.write(JSON.stringify({jsonrpc:'2.0',id:i,method,params})+'\n'); });
  await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'qa',version:'1'}});
  p.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized',params:{}})+'\n');
  const call=async(name,args={})=>{ const r=await rpc('tools/call',{name,arguments:args}); const c=r.result?.content||[]; return { err: !!r.result?.isError, text: c.map(x=>x.text??`[${x.type}]`).join('\n'), raw: r.result }; };
  return { p, call, logs,
    nav: async (url) => call('browser_navigate',{url}),
    ev: async (fn) => { const r = await call('browser_evaluate',{function: fn}); const m = /### Result\n([\s\S]*?)(\n### |$)/.exec(r.text); const js = m ? m[1].trim() : ''; try { return JSON.parse(js); } catch { return js; } },
    shot: (f) => call('browser_take_screenshot',{filename:f}),
    close: () => {
      try { process.kill(-p.pid, 'SIGKILL'); } catch { try { p.kill('SIGKILL'); } catch {} }
    },
  };
}
