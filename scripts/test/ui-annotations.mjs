import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};

// 1) 链路页的「列」选择器可用（保存视图功能已按产品决策删除，这里只验证列选择）
await b.nav(B+'/?'+Date.now()+'#/apm/traces?panel=table&filter=kind%3Allm'); await sleep(2600);
const colBtn = await b.ev(`(()=>{const btn=[...document.querySelectorAll('button')].find(x=>/列/.test(x.textContent)&&/⚙/.test(x.textContent));if(!btn)return 'no';btn.click();return 'ok'})()`);
await sleep(400);
const colPanel = await b.ev(`(()=>{const m=document.querySelector('.menu');return m?m.innerText.includes('显示列'):false})()`);
chk('LLM 链路「列」选择器可用', colBtn==='ok' && colPanel===true, `click=${colBtn} panel=${colPanel}`);
await b.ev(`document.body.click()`); await sleep(200);

// 前置：保证队列里有一条「待复核」样本。
// 这个队列没有删除接口，反复跑会把样本全部判完 → 默认（只看待复核）就空了。
// 所以先找一条还没进过队列的链路，用接口补一条 pending，再看 UI。
{
  const ann = await (await fetch(B + '/api/v1/annotations?status=all&limit=500')).json();
  const known = new Set((ann.items || []).map(x => x.trace_id));
  const trs = await (await fetch(B + '/api/v1/apm/traces?from=6h&limit=100')).json();
  const fresh = (trs.traces || []).map(t => t.trace_id).find(id => !known.has(id));
  if (fresh) {
    await fetch(B + '/api/v1/annotations/batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trace_ids: [fresh], queue: 'default', reason: 'suite-seed' }),
    });
  }
}

// 2) 加入标注队列：从链路详情头部加入（表格行没有行内按钮；批量勾选尚未接）
await b.nav(B+'/?'+Date.now()+'#/apm/traces?panel=table&filter=kind%3Allm');
await sleep(2200);
await b.ev(`(()=>{const tr=document.querySelector('.sg-table tbody tr')||document.querySelector('.tbl tbody tr');tr&&tr.click();return 1})()`);
// 点行先出 peek：直接从预览里「打开完整链路」（预览本身也能入队，这里测的是详情页入口）
await sleep(800);
await b.ev(`(()=>{document.querySelector('[data-testid="trace-peek-open"]')?.click(); return 1})()`);
await sleep(1200);
let add='no-page';
for (let i=0;i<30;i++){
  add = await b.ev(`(()=>{const btn=document.querySelector('[data-testid="trace-enqueue"]');if(!btn)return 'no-btn';btn.click();return 'ok'})()`);
  if (add==='ok') break;
  await sleep(300);
}
let toastTxt='';
for(let i=0;i<15;i++){ await sleep(150); toastTxt=await b.ev(`document.querySelector('.toast')?.textContent||''`); if(toastTxt) break; }
chk('链路详情可加入标注队列并有反馈', add==='ok' && /已加入标注队列/.test(String(toastTxt)), `${add} toast=${toastTxt}`);

// 3) 标注队列页显示真样本
await b.nav(B+'/#/annotations'); await sleep(2400);
const an=await b.ev(`(()=>({rows:document.querySelectorAll('.tbl tbody tr').length, kpis:[...document.querySelectorAll('.kpi')].map(k=>k.innerText.replace(/\\n/g,' ')).slice(0,2), mock:document.body.innerText.includes('示例数据')}))()`);
console.log('标注页:', JSON.stringify(an).slice(0,260));
chk('标注队列显示真实样本', an.rows>0 && an.mock===false, JSON.stringify(an).slice(0,160));
// 4) 判定：通过
const decide=await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');if(!tr)return 'no';const btn=[...tr.querySelectorAll('button')].find(x=>x.textContent.trim()==='通过');if(!btn)return 'no-btn';btn.click();return 'ok'})()`);
let decided={toast:'',hash:''};
for(let i=0;i<10;i++){ await sleep(150); decided=await b.ev(`(()=>({toast:document.querySelector('.toast')?.textContent||'', hash:location.hash}))()`); if(decided.toast) break; }
chk('判定通过有反馈', /已标记通过/.test(String(decided.toast)), JSON.stringify(decided));
const api=await (await fetch(B+'/api/v1/annotations?status=all')).json();
chk('后端记录了判定结果', (api.items||[]).some(x=>x.status==='pass'), JSON.stringify(api.items?.slice(0,2)).slice(0,200));

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
