import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};

// 1) 保存视图：真存储（不弹 toast）
await b.nav(B+'/#/llm/traces'); await sleep(2600);
const sv=await b.ev(`(()=>{const btn=[...document.querySelectorAll('button')].find(x=>/^视图/.test(x.textContent.trim()));if(!btn)return 'no';btn.click();return 'ok'})()`);
await sleep(500);
const panel=await b.ev(`!!document.querySelector('.sv-panel')`);
chk('LLM 链路「视图」下拉可用', sv==='ok' && panel===true, `click=${sv} panel=${panel}`);
// 保存当前
const saved = await b.ev(`(()=>{const btn=[...document.querySelectorAll('.sv-panel button')].find(x=>x.textContent.includes('保存当前'));if(!btn)return 'no';btn.click();return 'ok'})()`);
await sleep(400);
const input=await b.ev(`(()=>{const ins=[...document.querySelectorAll('.sv-panel input')];const i=ins[ins.length-1];if(!i)return 'no';const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;set.call(i,'LLM 失败调用');i.dispatchEvent(new Event('input',{bubbles:true}));return 'ok'})()`);
const save2=await b.ev(`(()=>{const btn=[...document.querySelectorAll('.sv-panel button')].find(x=>x.textContent.trim()==='保存');if(!btn)return 'no';btn.click();return 'ok'})()`);
await sleep(600);
const stored=await b.ev(`JSON.parse(localStorage.getItem('obs:savedViews')||'[]').map(v=>v.name)`);
chk('保存视图真的落盘（localStorage）', Array.isArray(stored) && stored.includes('LLM 失败调用'), JSON.stringify(stored));

// 2) 加入标注队列：真的 POST
await b.ev(`document.body.click()`); await sleep(200);
const add=await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');if(!tr)return 'no-row';const btn=[...tr.querySelectorAll('button')].find(x=>x.textContent.includes('加入标注队列'));if(!btn)return 'no-btn';btn.click();return 'ok'})()`);
await sleep(800);
const modal=await b.ev(`!!document.querySelector('.modal, .dlg')`);
chk('点「加入标注队列」打开弹窗', add==='ok' && modal===true, `add=${add} modal=${modal}`);
await b.ev(`(()=>{const btn=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='加入');btn&&btn.click();return 1})()`);
let toastTxt='';
for(let i=0;i<10;i++){ await sleep(150); toastTxt=await b.ev(`document.querySelector('.toast')?.textContent||''`); if(toastTxt) break; }
chk('加入后有成功反馈', /已加入/.test(String(toastTxt)), String(toastTxt));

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
