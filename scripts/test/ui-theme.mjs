// 主题回归：默认浅色 / 切换深色并持久化 / 刷新保持 / 关键对比度 / 图表颜色随主题
import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};
/** 轮询到 fn 返回真值为止（返回最后一次的值）：图是异步画出来的，固定 sleep 要么慢要么假绿。 */
async function until(fn,ms=15000,gap=250){const end=Date.now()+ms;let last=null;while(Date.now()<end){last=await fn();if(last)return last;await sleep(gap);}return last;}

await b.nav(B+'/?'+Date.now()+'#/'); await sleep(2400);
const initial=await b.ev(`(()=>({theme:document.documentElement.getAttribute('data-theme')||'light', bg:getComputedStyle(document.body).backgroundColor}))()`);
chk('默认浅色主题', initial.theme==='light', JSON.stringify(initial));

// 图标必须是 SVG（字符字形在 Linux 字体下会变形/像括号）
const icon=await b.ev(`(()=>{const btn=document.querySelector('.theme-toggle');if(!btn)return null;const r=btn.getBoundingClientRect();
  return {svg:!!btn.querySelector('svg'), w:Math.round(r.width), h:Math.round(r.height), text:btn.textContent.trim()}})()`);
chk('切换图标是 SVG 且尺寸稳定', icon && icon.svg===true && icon.text==='' && icon.w===32, JSON.stringify(icon));

await b.ev(`(()=>{const btn=document.querySelector('.theme-toggle');if(!btn)return 0;btn.click();return 1})()`);
await sleep(700);
const dark=await b.ev(`(()=>({theme:document.documentElement.getAttribute('data-theme'), bg:getComputedStyle(document.body).backgroundColor, stored:localStorage.getItem('obs:theme')}))()`);
chk('可切到深色并持久化', dark.theme==='dark' && dark.stored==='dark' && dark.bg!=='rgb(255, 255, 255)', JSON.stringify(dark));

// 深色下关键文本对比度 ≥ 4.5
const contrast=await b.ev(`(()=>{
  const lum=(c)=>{const [r,g,bb]=c.map(v=>{v/=255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4)});return 0.2126*r+0.7152*g+0.0722*bb};
  const parse=(s)=>{const m=s.match(/rgba?\\(([^)]+)\\)/);if(!m)return null;return m[1].split(',').map(Number).slice(0,3)};
  const bgOf=(el)=>{let n=el;while(n){const cs=getComputedStyle(n);if(cs.backgroundColor!=='rgba(0, 0, 0, 0)')return parse(cs.backgroundColor);n=n.parentElement}return [255,255,255]};
  const ratio=(a,c)=>{const l1=lum(a),l2=lum(c);const hi=Math.max(l1,l2),lo=Math.min(l1,l2);return (hi+0.05)/(lo+0.05)};
  const out={};
  for(const sel of ['.dim','.tbl tbody td','.tbl thead th','.kpi-foot','.rail-item']){
    const el=document.querySelector(sel); if(!el) continue;
    const fg=parse(getComputedStyle(el).color); if(!fg) continue;
    out[sel]=Number(ratio(fg,bgOf(el)).toFixed(2));
  }
  return out;
})()`);
chk('深色关键文本对比度 ≥ 4.5', Object.values(contrast).every(v=>v>=4.5), JSON.stringify(contrast));

// 刷新保持深色（首屏脚本）
await b.nav(B+'/?'+Date.now()+'#/apm/traces'); await sleep(2300);
chk('刷新后保持深色', (await b.ev(`document.documentElement.getAttribute('data-theme')`))==='dark', '');
await b.shot('/tmp/pw/theme-dark-traces.png');

// 深色下图表正常渲染。
// 链路页默认是「列表」视图（每条链路一张卡，页面里没有任何 chart）；出图的视图是「时序」
// panel（p95 与条数两张 ECharts 图）。旧写法直接数 /traces 的 canvas，页面改成四视图后恒为 0
// —— 不是时序竞争，也不是页面 bug，是断言打在了没有图的视图上。这里显式切到「时序」并轮询
// 到图出现，再采样像素确认真的画了东西（排除「canvas 存在但一片空白」的假通过）。
const panelClick=await b.ev(`(()=>{const e=document.querySelector('[data-testid="traces-panel-timeseries"]');if(!e)return 'missing';e.click();return 'ok'})()`);
const chart=await until(async()=>{
  const s=await b.ev(`(()=>{
    const cs=[...document.querySelectorAll('canvas')]; const c=cs[0];
    if(!c) return null;
    const g=c.getContext('2d'); if(!g) return null;
    const d=g.getImageData(0,0,c.width,c.height).data;
    let ink=0; for(let i=3;i<d.length;i+=4) if(d[i]!==0) ink++;
    return {n:cs.length,w:c.width,h:c.height,ink};
  })()`);
  return s && s.n>0 && s.ink>0 ? s : null;
},15000);
const chartDiag=chart ? JSON.stringify(chart)
  : JSON.stringify(String(await b.ev(`(document.querySelector('.page')?.innerText||document.body.innerText||'').slice(0,200)`)).replace(/\n/g,' | '));
chk('深色下图表正常渲染', panelClick==='ok' && !!chart, `「时序」panel=${panelClick} canvas=${chartDiag}`);

// 切回浅色
await b.ev(`(()=>{document.querySelector('.theme-toggle').click();return 1})()`);
await sleep(500);
const light=await b.ev(`(()=>({theme:document.documentElement.getAttribute('data-theme')||'light', stored:localStorage.getItem('obs:theme'), bg:getComputedStyle(document.body).backgroundColor}))()`);
chk('切回浅色', light.theme==='light' && light.stored==='light' && light.bg==='rgb(255, 255, 255)', JSON.stringify(light));

// 切主题后图要重绘（Chart 组件按 useTheme 重算颜色）：canvas 不能因为换主题消失。
const redrawn=await until(async()=>{const n=await b.ev(`document.querySelectorAll('canvas').length`);return typeof n==='number'&&n>0?n:null;},10000);
chk('切主题后图表重绘（canvas 仍在）', redrawn>0, String(redrawn));

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
