import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ds } from '../data';
import { PageWrap, Pill, Table, TitleRow, QueryRow, TimePicker, TabRow, Toolbar, ViewsBar, nf, pct, ms } from '../ui';
import { useRange } from '../hooks';
import type { Service } from '../types';

const LINK = ['service', 'pod', 'trace_id'] as const;

export default function Apps() {
  const nav = useNavigate();
  const { range, setRange, compare, setCompare } = useRange();
  const [q, setQ] = useState('');
  const [tab, setTab] = useState('list');
  const rows = ds.services().filter(s => !q || s.name.includes(q) || s.source.includes(q));

  return (
    <PageWrap>
      <TitleRow title="应用" crumb="APM" actions={<button className="btn btn-primary">+ 新建 Monitors</button>} />
      <ViewsBar name="应用 · 全量" right={<button className="btn btn-ghost">共享</button>} />
      <QueryRow value={q} onChange={setQ} placeholder="过滤：service:order-api source:skywalking" right={<TimePicker value={range} compare={compare} onChange={setRange} onCompare={setCompare} />} />
      <TabRow tabs={[['list', '列表', rows.length], ['ownership', '归属'], ['reliability', '可靠性'], ['performance', '性能']]} value={tab} onChange={setTab} />
      <Toolbar>
        <span className="dim">服务 {rows.length} 个 · 来源：SkyWalking {rows.filter(r => r.source === 'skywalking').length} · OTel {rows.filter(r => r.source === 'otel').length}</span>
        <span className="spacer" />
        <span className="dim">关联完整度：</span>
        {LINK.map(k => <span key={k} className="mono" style={{ fontSize: 11 }}>{k} {rows.filter(r => r.link.trace.includes(k) && r.link.log.includes(k)).length}/{rows.length}</span>)}
      </Toolbar>
      <Table<Service>
        cols={[
          { key: 'name', label: '服务', render: r => <a onClick={e => { e.stopPropagation(); nav('/apps/' + r.name); }}>{r.name}</a> },
          { key: 'source', label: '来源', render: r => <Pill state="plain">{r.source === 'skywalking' ? 'SW' : 'OTel'}</Pill> },
          { key: 'pods', label: '实例', render: r => r.pods.length + ' 个' },
          { key: 'rps', label: 'req/s', right: true, render: r => nf(r.rps) },
          { key: 'err', label: '错误率', right: true, render: r => pct(r.err, 2) },
          { key: 'p95', label: 'p95', right: true, render: r => ms(r.p95) },
          {
            key: 'link', label: '关联键', render: r => {
              const l = r.link;
              return <span className="row" style={{ gap: 3 }}>{LINK.map(k => (
                (() => {
                  // 「关联键」判定必须是 AND：三源都带这个键，才真的能串起来。
                  // 只要有一个来源缺失，就标红并在 title 里说明缺在哪 —— 这是本项目的差异点。
                  const miss = (['metric', 'trace', 'log'] as const).filter(src => !l[src].includes(k));
                  const ok = miss.length === 0;
                  return (
                    <span key={k} title={ok ? `${k}：指标 / 链路 / 日志三源齐全` : `${k} 缺失于：${miss.map(m => ({ metric: '指标(Prom)', trace: '链路', log: '日志' }[m])).join(' / ')}`}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: ok ? 'var(--t2)' : 'var(--bad)', cursor: 'help' }}>
                      <i style={{ width: 6, height: 6, borderRadius: '50%', background: ok ? 'var(--ok)' : 'var(--bad)' }} />{k}
                    </span>
                  );
                })()
              ))}</span>;
            },
          },
        ]}
        rows={rows}
        onRow={r => nav('/apps/' + r.name)}
        rowTone={r => (r.err > 1 ? 'bad' : r.err > 0.3 ? 'warn' : 'ok')}
        rowActions={r => (<>
          <button onClick={() => nav('/apps/' + r.name)}>打开</button>
          <button onClick={() => nav('/apps/' + r.name)}>链路</button>
        </>)}
      />
    </PageWrap>
  );
}
