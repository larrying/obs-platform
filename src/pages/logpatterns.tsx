// 日志模式：Datadog Log Patterns 的等价（按模板聚类，而不是逐条看）
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Card, Chart, Empty, Kpi, PageWrap, Pill, Table, TimeRange, TitleRow, nf, pct } from '../ui';
import { logHistogram, logs } from '../data/mock';

interface Pattern { id: string; template: string; count: number; errors: number; services: string; sample: string }

export default function LogPatterns() {
  const nav = useNavigate();
  const [win, setWin] = useState('6h');
  const rows = useMemo(() => {
    const all = logs(win, 400);
    const bucket = new Map<string, { count: number; errors: number; svcs: Set<string>; sample: string }>();
    for (const r of all) {
      // 用「把数字/ID 换成占位符」的最朴素模板化，接近 Datadog 的模式聚合
      const tpl = String(r.body ?? '').replace(/\b\d+\b/g, '<n>').replace(/[0-9a-f]{8,}/gi, '<id>');
      const b = bucket.get(tpl) ?? { count: 0, errors: 0, svcs: new Set<string>(), sample: String(r.body ?? '') };
      b.count++; if (r.level === 'ERROR') b.errors++;
      if (r.service) b.svcs.add(r.service);
      bucket.set(tpl, b);
    }
    return [...bucket.entries()].map(([tpl, b], i) => ({
      id: 'p' + i, template: tpl, count: b.count, errors: b.errors,
      services: [...b.svcs].join(', ') || '—', sample: b.sample,
    })).sort((a, b) => b.count - a.count);
  }, [win]);
  const hist = useMemo(() => logHistogram(logs(win, 600)), [win]);

  return (
    <PageWrap>
      <TitleRow title={<span className="row" style={{ gap: 8 }}>日志模式<Pill state="plain">示例数据</Pill></span>}
        actions={<span className="dim" style={{ fontSize: 12 }}>{rows.length} 个模式</span>} />
      <div className="queryrow"><TimeRange value={win} onChange={setWin} />
        <span className="spacer" /><span className="dim" style={{ fontSize: 11.5 }}>把数字/ID 归一后按模板聚类</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="模式数" value={String(rows.length)} actions={false} />
          <Kpi label="错误模式" value={String(rows.filter(r => r.errors > 0).length)} tone="warn" actions={false} />
          <Kpi label="最高频" value={rows[0] ? nf(rows[0].count) + ' 条' : '—'} foot={rows[0]?.template.slice(0, 40)} actions={false} />
          <Kpi label="日志量" value={nf(logs(win, 1000).length * 12)} foot="估算" actions={false} />
        </div>
        <Card title="日志量" sub={`${win}`}>
          <Chart height={150} series={[
            { name: '日志', points: hist.map(h => ({ ts: h.ts, value: h.value })) },
            { name: '错误', points: hist.map(h => ({ ts: h.ts, value: h.errors })) },
          ]} />
        </Card>
        <div style={{ height: 10 }} />
        <Card title="模式" sub="点一行可跳到日志探索并带上该模板">
          {rows.length === 0 ? <Empty main="没有模式" why="窗口内没有日志" /> : (
            <Table<Pattern> dense
              rowTone={r => (r.errors / Math.max(1, r.count) > 0.3 ? 'bad' : r.errors ? 'warn' : 'ok')}
              cols={[
                { key: 'template', label: '模板', render: r => <span className="mono clamp1" style={{ maxWidth: 460 }}>{r.template}</span> },
                { key: 'count', label: '条数', right: true, sortable: true, render: r => nf(r.count) },
                { key: 'errors', label: '错误', right: true, sortable: true, render: r => (r.errors ? <span style={{ color: 'var(--bad)' }}>{nf(r.errors)}</span> : '0') },
                { key: 'rate', label: '错误率', right: true, render: r => pct((r.errors / Math.max(1, r.count)) * 100, 1) },
                { key: 'services', label: '服务', render: r => <span className="dim">{r.services}</span> },
                { key: 'sample', label: '示例', render: r => <span className="dim clamp1" style={{ maxWidth: 260 }}>{r.sample}</span> },
              ]}
              rows={rows.slice(0, 40)} onRow={r => nav('/logs?q=' + encodeURIComponent(r.template.replace(/<n>|<id>/g, '').trim().slice(0, 30)))} />
          )}
        </Card>
      </div>
    </PageWrap>
  );
}
