import { start } from './pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start();
await b.ev(`localStorage.removeItem('obs:win')`); const res=[];
const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const api=async p=>(await fetch(B+'/api/v1'+p)).json();

// 找一段有数据的窄窗口（前 5 条链路）
const tr=(await api('/traces?from=6h&limit=50')).traces;
const ts=tr.map(t=>t.start_ms).sort((a,b)=>a-b);
const from=ts[0]-1000, to=ts[Math.min(4,ts.length-1)]+1000;
// 与 UI 同口径：起止对齐整分钟（CustomRange 的做法），否则后端会把带秒的 to
// 向上取整到下一分钟，多算一条边界链路，断言必然差 1。
const align = (f, t) => [Math.floor(f / 60000) * 60000, Math.ceil(t / 60000) * 60000];
const [af, at] = align(from, to);
const expect=(await api(`/traces?from=${af}&to=${at}&limit=100`)).total;

for (const [name, base, kpiIdx] of [
  ['LLM 链路','/#/llm/traces',0],
  ['LLM 应用','/#/llm/apps',1],
  ['会话','/#/sessions',1],
]) {
  await b.nav(B+base); await sleep(2400);
  const opened = await b.ev(`(()=>{const x=[...document.querySelectorAll('.seg button')].find(t=>t.textContent.includes('自定义'));if(!x)return 'no';x.click();return 'ok'})()`);
  chk(`${name} 有「自定义」时间入口`, opened==='ok', opened);
  await sleep(400);
  const fmt = ms => { const d=new Date(ms); const p=n=>String(n).padStart(2,'0'); return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
  await b.ev(`(()=>{const ins=[...document.querySelectorAll('input[type=datetime-local]')];if(ins.length<2)return 0;const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    set.call(ins[0], ${JSON.stringify(fmt(from))}); ins[0].dispatchEvent(new Event('input',{bubbles:true}));
    set.call(ins[1], ${JSON.stringify(fmt(to))}); ins[1].dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
  await b.ev(`(()=>{const btn=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='应用');btn&&btn.click();return 1})()`);
  await sleep(2600);
  const st = await b.ev(`(()=>({hash: location.hash, label: [...document.querySelectorAll('.seg button')].map(b=>b.textContent).find(t=>t.includes('→'))||'', kpi:[...document.querySelectorAll('.kpi')].map(k=>k.innerText.replace(/\\n/g,' ')).slice(0,3), stats:(document.querySelector('.llm-stats')?.innerText||'').replace(/\\s+/g,' ')}))()`);
  chk(`${name} 应用后 URL 带绝对范围`, /win=\d+%7E\d+|win=\d+~\d+/.test(st.hash), st.hash);
  chk(`${name} 按钮显示精确区间`, /→/.test(st.label), st.label);
  // 与「界面实际应用的窗口」对齐比较：datetime-local 会丢掉秒，
  // 界面窗口未必等于测试脚本算出的那个，用 hash 里的 win 才可信。
  const winM = String(st.hash).match(/win=(\d+)(?:%7E|~)(\d+)/);
  if (name === 'LLM 链路' && winM) {
    // LLM 链路顶部已无 KPI 卡片，条数在紧凑统计条里（"20 条 · 均 …"）
    const kpiTotal = Number(String(st.stats||'').match(/^([\d,]+)\s*条/)?.[1]?.replace(/,/g,'') || -1);
    const apiTotal = (await api(`/traces?from=${winM[1]}&to=${winM[2]}&limit=100&query=${encodeURIComponent('ml_app:*')}`)).total;
    chk('LLM 链路 KPI 等于该窗口接口值', kpiTotal === apiTotal, `ui=${kpiTotal} api=${apiTotal}`);
  }
  if (name === 'LLM 应用' && winM) {
    const reqs = Number((st.kpi[1]||'').match(/(?:请求|调用)\s*([\d,]+)/)?.[1]?.replace(/,/g,'') || -1);
    const apps = (await api(`/applications?from=${winM[1]}&to=${winM[2]}`)).applications || [];
    const sum = apps.reduce((n, a) => n + (a.requests || 0), 0);
    chk('LLM 应用 请求数等于该窗口接口值', reqs === sum, `ui=${reqs} api=${sum}`);
  }
  if (name === '会话') {
    const s = Number((st.kpi[0]||'').match(/会话\s*([\d,]+)/)?.[1]?.replace(/,/g,'') || -1);
    const apiSess = (await api(`/sessions?from=${from}&to=${to}`)).total;
    chk('会话数等于该窗口接口值', s === apiSess, `ui=${s} api=${apiSess}`);
  }
}
const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
