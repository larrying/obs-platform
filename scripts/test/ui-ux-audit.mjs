// 全菜单 UX 走查：每页检查标题 / 下一步指引 / 禁用按钮是否有说明 / console 错误 / AI 助手上下文
import { start } from '../pwlib.mjs';
const B=(process.argv[2]||'http://127.0.0.1:18700').replace(/\/$/,'');
const b=await start(); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; const chk=(n,ok,d='')=>{res.push([n,ok]);console.log((ok?'PASS  ':'FAIL  ')+n+(ok?'':'  · '+d));};

const PAGES=[
 ['概览','/'],['LLM 应用','/apps?type=llm'],['LLM 链路','/llm/traces'],['会话','/sessions'],['话题聚类','/patterns'],
 ['评估','/quality?tab=evals'],['Prompt 管理','/quality?tab=prompts'],['实验','/quality?tab=experiments'],['标注队列','/annotations'],
 ['服务','/apps'],['链路','/traces'],['服务地图','/topology'],['错误追踪','/problems'],
 ['日志探索','/logs'],['日志模式','/logs/patterns'],
 ['指标探索','/metrics'],['主机','/hosts'],['容器','/containers'],['数据库','/databases'],['中间件','/middleware'],
 ['监控器','/alerts'],['SLO','/slo'],['告警投递','/alerts?tab=channels'],['事件','/events'],
 ['接入与数据源','/datasources'],['成本与用量','/cost'],['存储与保留','/platform/storage'],['访问与审计','/platform/access'],
];

for (const [name, path] of PAGES) {
  await b.nav(B+'/?'+Date.now()+'#'+path);
  // 部分页面首屏要并发拉多个接口（日志要 facets+query，2.1s 偶尔只画出骨架）。
  // 等到正文有实际内容（>800 字）或最多 7s，避免把加载时序误判成"页面没内容"。
  for (let i = 0; i < 20; i++) {
    const len = await b.ev('document.body.innerText.length');
    if (len > 800) break;
    await sleep(350);
  }
  await sleep(400);
  const s = await b.ev(`(()=>{
    const txt=document.body.innerText;
    const disabled=[...document.querySelectorAll('button[disabled]')];
    return {
      title:(document.querySelector('.ph-title')?.innerText||'').split('\\n')[0].trim() || (document.querySelector('h1')?.innerText||'').trim(),
      hasNext: txt.includes('下一步'),
      rows: document.querySelectorAll('.tbl tbody tr, .dash-w, .kpi, [data-testid^="logs-row-"], [data-testid="metrics-catalog-item"], [data-testid="traces-card"], [data-testid^="infra-row-"], [data-testid^="containers-row-"], [data-testid^="alerts-rule-row-"]').length,
      // 未配置数据源时页面给出的是「原因 + 重试」的可操作错误块，这也算有内容
      errPanel: !!document.querySelector('[data-testid="metrics-error"]'),
      emptyBtn: [...document.querySelectorAll('.empty button')].length,
      disabledNoTip: disabled.filter(x=>!x.title).map(x=>x.textContent.trim()).slice(0,3),
      disabledCount: disabled.length,
      badToast: [...document.querySelectorAll('button')].filter(x=>/示例/.test(x.textContent)).length,
      len: txt.length,
    };
  })()`);
  chk(`${name} 有可见标题`, !!s.title, JSON.stringify(s).slice(0,120));
  chk(`${name} 有下一步指引或可操作内容`, s.hasNext || s.emptyBtn>0 || s.rows>0 || s.errPanel, JSON.stringify(s).slice(0,140));
  chk(`${name} 禁用按钮都有说明`, s.disabledNoTip.length===0, JSON.stringify(s.disabledNoTip));
  // AI 助手：每页都能唤起，且上下文是中文页面名
  await b.ev(`(()=>{const btn=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('AI 助手'));btn&&btn.click();return 1})()`);
  await sleep(500);
  const ctx = await b.ev(`document.querySelector('.cp2-ctx')?.innerText.replace(/\\n/g,' ') || ''`);
  const sug = await b.ev(`document.querySelectorAll('.cp2-sug').length`);
  chk(`${name} AI 助手可唤起且带上下文`, /正在看/.test(String(ctx)) && String(ctx).replace('正在看','').trim().length>0 && sug>0, String(ctx));
  await b.ev(`(()=>{const x=[...document.querySelectorAll('.cp2-head button')].find(b=>b.textContent.trim()==='✕');x&&x.click();return 1})()`);
  await sleep(200);
}

const errs = await b.call('browser_console_messages',{level:'error'});
const errText = String(errs.text||'');
chk('无 console 错误', !/\\[ERROR\\]/.test(errText) || /favicon/.test(errText), errText.slice(0,200));

const bad=res.filter(([,ok])=>!ok);
console.log(`\n${res.length-bad.length}/${res.length} passed`);
b.close(); process.exit(bad.length?1:0);
