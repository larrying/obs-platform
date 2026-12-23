// 事件流：Datadog Events 的等价物（告警/问题/部署/评论 混排在一条时间线上）
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Card, Chart, Drawer, Empty, Kpi, PageWrap, Pill, Table, TimeRange, TitleRow, nf, ts, tsFull } from '../ui';


type Kind = 'alert' | 'issue' | 'deploy' | 'note';
interface Ev { ts: number; kind: Kind; title: string; source: string; service: string; tags: string[] }

const KINDS: Record<Kind, { label: string; state: 'bad' | 'warn' | 'ok' | 'plain' }> = {
  alert: { label: '告警', state: 'bad' },
  issue: { label: '问题', state: 'warn' },
  deploy: { label: '部署', state: 'ok' },
  note: { label: '备注', state: 'plain' },
};

function seed(): Ev[] {
  const now = Date.now();
  const base: [Kind, string, string, string][] = [
    ['alert', '成本异常增长 · cost >60', 'rule_cost', 'cs-agent'],
    ['issue', '整体错误率 16.7%', 'error_rate:all', 'all'],
    ['deploy', 'cs-agent v1.42 发布', 'ci/cd', 'cs-agent'],
    ['note', '已确认：上游模型限流导致超时', 'alice', 'cs-agent'],
    ['alert', 'P95 延迟劣化 · p95 >6000', 'rule_p95', 'dev-assistant'],
    ['issue', '工具 run_linter 失败率 12%', 'tool_failure', 'dev-assistant'],
    ['deploy', 'support-refund prompt v3 上线', 'prompt', 'cs-agent'],
    ['alert', '单服务错误率 · [service=sales-copilot]', 'rule_svc_err', 'sales-copilot'],
    ['issue', '退款/售后链路失败率上升', 'patterns', 'cs-agent'],
    ['deploy', 'sales-copilot 换模型 gpt-4o → qwen-max', 'model', 'sales-copilot'],
  ];
  return base.map(([kind, title, source, service], i) => ({
    ts: now - i * 37 * 60_000,
    kind, title, source, service,
    tags: kind === 'alert' ? ['alert', 'production'] : kind === 'deploy' ? ['deploy', service] : ['issue'],
  }));
}

const WIN_MS: Record<string, number> = { '15m': 9e5, '1h': 36e5, '6h': 216e5, '24h': 864e5, '7d': 6048e5 };

export default function Events() {
  const nav = useNavigate();
  const [win, setWin] = useState('24h');
  const [groupBy, setGroupBy] = useState<'kind' | 'service' | 'source'>('kind');
  const [kind, setKind] = useState<'全部' | Kind>('全部');
  const [q, setQ] = useState('');
  const [sel, setSel] = useState<Ev | null>(null);
  const all = useMemo(seed, []);
  const rows = all
    .filter(e => e.ts >= Date.now() - (WIN_MS[win] ?? 864e5))
    .filter(e => kind === '全部' || e.kind === kind)
    .filter(e => !q || (e.title + e.source + e.service).toLowerCase().includes(q.toLowerCase()));

  return (
    <PageWrap>
      <TitleRow title="事件" actions={<Pill state="plain">示例数据</Pill>} />
      <div className="queryrow">
        <div className="seg">
          {(['全部', 'alert', 'issue', 'deploy', 'note'] as const).map(k => (
            <button key={k} className={kind === k ? 'on' : ''} onClick={() => setKind(k)}>
              {k === '全部' ? '全部' : KINDS[k].label}
            </button>
          ))}
        </div>
        <input className="input" style={{ maxWidth: 240 }} value={q} onChange={e => setQ(e.target.value)} placeholder="搜索事件 / 服务 / 来源…" />
        <TimeRange value={win} onChange={setWin} />
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 11.5 }}>{rows.length} 条</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          {(['alert', 'issue', 'deploy', 'note'] as Kind[]).map(k => (
            <Kpi key={k} label={KINDS[k].label} value={nf(all.filter(e => e.kind === k).length)}
              tone={k === 'alert' ? 'bad' : k === 'issue' ? 'warn' : 'neutral'} foot={`最近 ${win}`} />
          ))}
        </div>
        <Card title="事件分布" sub={`${win} · 按${groupBy === 'kind' ? '类型' : groupBy === 'service' ? '对象' : '来源'}堆叠`}>
          <Chart height={150} series={(() => {
            const buckets = 24;
            const span = (WIN_MS[win] ?? 864e5) / buckets;
            const keys = groupBy === 'kind' ? (['alert', 'issue', 'deploy', 'note'] as const)
              : [...new Set(rows.map(r => (groupBy === 'service' ? r.service : r.source)))];
            return keys.map((k, i) => ({
              name: String(k), chart: 'bar' as const,
              points: Array.from({ length: buckets }, (_, b) => {
                const from = Date.now() - (WIN_MS[win] ?? 864e5) + b * span;
                const to = from + span;
                const n = rows.filter(r => r.ts >= from && r.ts < to && (groupBy === 'kind' ? r.kind === k : (groupBy === 'service' ? r.service : r.source) === k)).length;
                return { ts: from, value: n };
              }),
            }));
          })()} />
          <div className="row" style={{ gap: 6, marginTop: 6 }}>
            <span className="dim" style={{ fontSize: 11.5 }}>Group by</span>
            <div className="seg">
              {(['kind', 'service', 'source'] as const).map(g => <button key={g} className={groupBy === g ? 'on' : ''} onClick={() => setGroupBy(g)}>{g}</button>)}
            </div>
          </div>
        </Card>
        <div style={{ height: 10 }} />
        <Card title="时间线" sub="按时间倒序；点一行查看关联对象">
          {rows.length === 0 ? <Empty main="没有匹配事件" why="换个筛选或时间窗" /> : (
            <Table<Ev> dense
              rowTone={r => (r.kind === 'alert' ? 'bad' : r.kind === 'issue' ? 'warn' : undefined)}
              cols={[
                { key: 'ts', label: '时间', render: r => <span className="mono">{ts(r.ts)}</span> },
                { key: 'kind', label: '类型', render: r => <Pill state={KINDS[r.kind].state}>{KINDS[r.kind].label}</Pill> },
                { key: 'title', label: '事件' },
                { key: 'service', label: '对象', render: r => <a className="mono" onClick={e => { e.stopPropagation(); nav('/apm/services/' + r.service); }}>{r.service}</a> },
                { key: 'source', label: '来源', render: r => <span className="dim mono">{r.source}</span> },
                { key: 'tags', label: '标签', render: r => <span className="row" style={{ gap: 4 }}>{r.tags.map(t => <Pill key={t} state="plain">{t}</Pill>)}</span> },
              ]}
              rows={rows}
              onRow={r => setSel(r)} />
          )}
        </Card>
      </div>
      {sel && (
        <Drawer title={<span className="row" style={{ gap: 8 }}><Pill state={KINDS[sel.kind].state}>{KINDS[sel.kind].label}</Pill>{sel.title}</span>}
          onClose={() => setSel(null)}>
          <div className="row" style={{ gap: 6, padding: '10px 16px', flexWrap: 'wrap', borderBottom: '1px solid var(--line)' }}>
            {sel.tags.map(t => <Pill key={t} state="plain">{t}</Pill>)}
            <span className="spacer" />
            <button className="btn" onClick={() => { nav(sel.kind === 'alert' ? '/alerts' : sel.kind === 'issue' ? '/apm/exceptions' : '/apm/services/' + sel.service); setSel(null); }}>
              打开{sel.kind === 'alert' ? '告警' : sel.kind === 'issue' ? '问题' : '服务页'} →
            </button>
          </div>
          <dl className="kv" style={{ borderBottom: '1px solid var(--line)' }}>
            <dt>时间</dt><dd>{tsFull(sel.ts)}</dd>
            <dt>类型</dt><dd>{KINDS[sel.kind].label}</dd>
            <dt>对象</dt><dd className="mono">{sel.service}</dd>
            <dt>来源</dt><dd className="mono">{sel.source}</dd>
          </dl>
          <div className="pad" style={{ paddingBottom: 0 }}>
            <Card title="这个事件说明什么">
              <div style={{ fontSize: 13, lineHeight: 1.7, color: 'var(--t2)' }}>
                {sel.kind === 'alert' && `监控规则 ${sel.source} 触发：${sel.title}。同类事件过去 ${win} 内出现 ${all.filter(e => e.kind === 'alert' && e.source === sel.source).length} 次；建议结合指标页的对比周期确认是否为趋势性劣化。`}
                {sel.kind === 'issue' && `检测到异常：${sel.title}。问题详情页可看到受影响的服务与时间分布。`}
                {sel.kind === 'deploy' && `变更事件：${sel.title}。变更后 1 小时内的错误率/延迟对比可在指标页用「对比周期」查看。`}
                {sel.kind === 'note' && `人工备注（${sel.source}）：${sel.title}`}
              </div>
            </Card>
          </div>
          <div className="pad">
            <Card title="关联对象" sub="跳转后当前侧栏会关闭">
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <button className="chip" onClick={() => { nav('/apm/services/' + sel.service); setSel(null); }}>服务 {sel.service}</button>
                {sel.kind === 'alert' && <button className="chip" onClick={() => { nav('/alerts'); setSel(null); }}>告警规则 {sel.source}</button>}
                {sel.kind === 'issue' && <button className="chip" onClick={() => { nav('/apm/exceptions'); setSel(null); }}>问题列表</button>}
                <button className="chip" onClick={() => { nav('/metrics'); setSel(null); }}>指标（对比变更前后）</button>
              </div>
            </Card>
          </div>
        </Drawer>
      )}
    </PageWrap>
  );
}
