import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ds } from '../data';
import {
  Card, Drawer, Facets, Histogram, LevelText, PageWrap, Pill, ResultsHeader, Table, TagChip,
  TimePicker, TitleRow, QueryRow, TabRow, ViewsBar, nf, ts, tsFull,
} from '../ui';
import type { FacetGroup } from '../ui';
import { useRange } from '../hooks';
import type { LogRow } from '../types';

const IDX: [string, string][] = [['all', '全部'], ['doris', 'Doris'], ['es', 'ES']];

export default function Logs() {
  const nav = useNavigate();
  const { range, setRange, compare, setCompare, minutes, zoom, label } = useRange();
  const [q, setQ] = useState('');
  const [facet, setFacet] = useState<Record<string, string[]>>({});
  const [idx, setIdx] = useState<'all' | 'doris' | 'es'>('all');
  const [group, setGroup] = useState('fields');
  const [vis, setVis] = useState('list');
  const [sel, setSel] = useState<LogRow | null>(null);
  const [selTab, setSelTab] = useState('attrs');

  const rows = useMemo(() => {
    const base = ds.logs({ text: q, index: idx, n: 200, fromMin: minutes });
    // facet 勾选 = 多选 OR（同组内），组间 AND —— 与 Datadog 一致
    return base.filter(r => Object.entries(facet).every(([group, vals]) => {
      if (!vals.length) return true;
      if (group === '来源索引') return vals.includes(r.index);
      if (group === '级别') return vals.includes(r.level);
      if (group === '服务') return vals.includes(r.service);
      if (group === 'Pod') return vals.includes(r.pod);
      return true;
    }));
  }, [q, idx, minutes, facet]);
  const hist = useMemo(() => ds.logHistogram(minutes), [minutes]);
  const missing = rows.filter(r => !r.traceId).length;
  // 直方图按分钟对齐：错误单独一条红色叠加（Datadog 的直方图签名）
  const errs = useMemo(() => {
    const m = new Map<number, number>();
    rows.filter(r => r.level === 'ERROR').forEach(r => {
      const k = Math.floor(r.ts / 60000) * 60000;
      m.set(k, (m.get(k) ?? 0) + 8);
    });
    return hist.map(h => ({ ts: h.ts, value: m.get(h.ts) ?? 0 }));
  }, [rows, hist]);

  const facets: FacetGroup[] = [
    { title: '来源索引', items: (['doris', 'es'] as const).map(k => ({ label: k, count: rows.filter(r => r.index === k).length })) },
    { title: '级别', items: (['ERROR', 'WARN', 'INFO'] as const).map(l => ({ label: l, count: rows.filter(r => r.level === l).length })) },
    { title: '服务', items: [...new Set(rows.map(r => r.service))].slice(0, 8).map(s => ({ label: s, count: rows.filter(r => r.service === s).length })) },
    { title: 'Pod', items: [...new Set(rows.filter(r => r.pod).map(r => r.pod))].slice(0, 6).map(pd => ({ label: pd, count: rows.filter(r => r.pod === pd).length })) },
  ];

  return (
    <PageWrap>
      <TitleRow title="日志" crumb="Log Explorer" actions={<><button className="btn">分享</button><button className="btn btn-primary">+ 建 Monitors</button></>} />
      <ViewsBar name="日志 · 生产错误优先" right={<span className="dim" style={{ fontSize: 11 }}>视图保存查询 + 时间窗 + 分组方式</span>} />
      <QueryRow
        value={q}
        onChange={setQ}
        label="Search for"
        placeholder='service:order-api status:error "timeout"'
        right={
          <div className="row" style={{ gap: 6 }}>
            <div className="seg">{IDX.map(([k, l]) => <button key={k} className={k === idx ? 'on' : ''} onClick={() => setIdx(k as 'all' | 'doris' | 'es')}>{l}</button>)}</div>
            <TimePicker value={range} compare={compare} onChange={setRange} onCompare={setCompare} />
            <span className="dim" style={{ fontSize: 11 }}>{label === 'custom' ? '自定义' : ''}</span>
            <button className="btn btn-primary">+ 添加</button>
          </div>
        }
      />
      {/* 两行控件，标签在左（Datadog：Group into / Visualize as） */}
      <div className="ctrlrows">
        <div className="ctrlrow">
          <span className="ctrl-label">分组</span>
          <div className="seg" style={{ height: 28 }}>
            {[['fields', '字段'], ['patterns', '模式'], ['transactions', '事务']].map(([k, l]) => (
              <button key={k} className={k === group ? 'on' : ''} onClick={() => setGroup(k)} style={{ padding: '0 10px' }}>{l}</button>
            ))}
          </div>
          <span className="ctrl-hint">{group === 'fields' ? '按字段分组，直方图变堆叠' : group === 'patterns' ? '把变量段替换成 <*> 显示模板与计数' : '按 trace / 请求聚合'}</span>
        </div>
        <div className="ctrlrow">
          <span className="ctrl-label">展示为</span>
          <div className="seg" style={{ height: 28 }}>
            {[['list', '列表'], ['timeseries', '时序'], ['toplist', 'Top 列表']].map(([k, l]) => (
              <button key={k} className={k === vis ? 'on' : ''} onClick={() => setVis(k)} style={{ padding: '0 10px' }}>{l}</button>
            ))}
          </div>
        </div>
      </div>
      <Histogram points={hist} errors={errs} height={104} onSelect={zoom} />
      <div className="split" style={{ flex: 1, minHeight: 0 }}>
        <Facets groups={facets} total={rows.length} onToggle={(g, v) => setFacet(f => {
          const cur = f[g] ?? [];
          return { ...f, [g]: cur.includes(v) ? cur.filter(x => x !== v) : [...cur, v] };
        })} />
        <div className="maincol">
          <ResultsHeader
            label={<>{nf(rows.length)} 条日志 · 缺 trace_id {missing} 条（不可跳转）· {group === 'fields' ? '按字段' : group === 'patterns' ? '按模式' : '按事务'}{vis === 'list' ? '' : ` · ${vis === 'timeseries' ? '时序' : 'Top 列表'}视图`}</>}
            right={<>
              <button className="btn btn-ghost">下载 CSV</button>
              <button className="btn btn-ghost">更多…</button>
              <button className="btn btn-ghost">⚙ 选项</button>
            </>}
          />
          <Table<LogRow>
            logs
            rowTone={r => (r.level === 'ERROR' ? 'bad' : r.level === 'WARN' ? 'warn' : undefined)}
            rowActions={r => (<>
              <button onClick={() => setSel(r)}>详情</button>
              {r.traceId && <button onClick={() => nav('/trace/' + r.traceId)}>链路</button>}
            </>)}
            cols={[
              { key: 'ts', label: '时间', sortable: true, cls: 'time', render: r => <span className="tnum">{ts(r.ts)}</span> },
              { key: 'level', label: '级别', render: r => <LevelText level={r.level} /> },
              { key: 'service', label: '服务' },
              { key: 'pod', label: 'pod', render: r => r.pod || <span className="dim">—</span> },
              { key: 'body', label: '内容' },
              { key: 'index', label: '来源', render: r => <Pill state="plain">{r.index}</Pill> },
              { key: 'traceId', label: 'trace', render: r => r.traceId ? <a className="mono" onClick={e => { e.stopPropagation(); nav('/trace/' + r.traceId); }}>{r.traceId.slice(6, 18)}</a> : <span className="dim">—</span> },
            ]}
            rows={rows}
            initialSort={{ key: 'ts', dir: 'desc' }}
            onRow={setSel}
          />
        </div>
      </div>

      {sel && (
        <Drawer title={<span className="row" style={{ gap: 8 }}>
          <Pill state={sel.level === 'ERROR' ? 'bad' : sel.level === 'WARN' ? 'warn' : 'ok'}>{sel.level}</Pill>
          <span className="mono" style={{ fontSize: 12 }}>{tsFull(sel.ts)}</span>
        </span>} onClose={() => setSel(null)}>
          <div className="row" style={{ gap: 6, padding: '10px 16px', flexWrap: 'wrap', borderBottom: '1px solid var(--line)' }}>
            <TagChip k="service" v={sel.service} />
            {sel.pod && <TagChip k="pod" v={sel.pod} />}
            <TagChip k="index" v={sel.index} />
            {sel.traceId ? <TagChip k="trace_id" v={sel.traceId.slice(0, 18)} /> : <Pill state="warn">缺 trace_id</Pill>}
          </div>
          <div className="pad mono" style={{ fontSize: 12, whiteSpace: 'pre-wrap', borderBottom: '1px solid var(--line)' }}>{sel.body}</div>
          <TabRow tabs={[['attrs', '事件属性'], ['trace', '链路 1'], ['metrics', '指标']]} value={selTab} onChange={setSelTab} />
          <dl className="kv">
            <dt>时间</dt><dd>{tsFull(sel.ts)}</dd>
            <dt>级别</dt><dd>{sel.level}</dd>
            <dt>服务</dt><dd>{sel.service}</dd>
            <dt>Pod</dt><dd>{sel.pod || '未注入'}</dd>
            <dt>来源索引</dt><dd>{sel.index === 'doris' ? 'Doris（SQL 下推）' : 'Elasticsearch（_search）'}</dd>
            <dt>trace_id</dt><dd className="mono">{sel.traceId || '— （该行无法关联链路）'}</dd>
          </dl>
          <div className="pad">
            {sel.traceId ? (
              <Card title="关联链路" sub="按 trace_id 下推 SkyWalking / OTel">
                <button className="btn btn-primary" onClick={() => { setSel(null); nav('/trace/' + sel.traceId); }}>打开链路 →</button>
              </Card>
            ) : (
              <Card title="无法关联链路" sub="该行日志未注入 trace_id">
                <div className="dim" style={{ fontSize: 12 }}>这是「关联可行性盘点」要报出来的缺口：日志侧 trace_id 注入率没到 100%，UI 只能如实标注，不能伪造关联。</div>
              </Card>
            )}
          </div>
        </Drawer>
      )}
    </PageWrap>
  );
}
