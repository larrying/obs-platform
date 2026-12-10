// 数据源：只对接 3 类 —— 链路 OTel（内建摄入）、指标 Prometheus、日志 HTTP（obs-v1 契约）。
// 每个数据源一个 tab，tab 里的两个动作都是真的：
// · 测试连接 = 后端真发一次请求（未配置就直说“未配置”，不给假绿灯）
// · 看原始数据 = 后端真读一次明细（未接入就说明没有数据，而不是弹个“示例”）
import { useCallback, useEffect, useState } from 'react';
import { agentApi, type ADataSource, type APipeline, type ASourceRawRow, type ASourceTest } from '../data/agentApi';
import { Card, Drawer, Empty, ErrorState, Kpi, PageWrap, Pill, SkeletonRows, Table, TabRow, TitleRow, nf, toast, ts } from '../ui';
import { PiiRulesCard } from '../components/settings/PiiRulesCard';
import { errText, useHashTab } from '../hooks';

/** 状态只有四档，且都由事实推出：有数据 > 测通了 > 配了没测 > 没配。 */
function stateOf(s: ADataSource): { label: string; state: 'ok' | 'warn' | 'bad' | 'plain' } {
  if (s.coverage > 0) return { label: '已接入', state: 'ok' };
  if (s.last_test?.ok) return { label: '可达未取数', state: 'warn' };
  if (s.last_test && !s.last_test.ok) return { label: '不可达', state: 'bad' };
  if (s.configured || s.builtin) return { label: '待验证', state: 'warn' };
  return { label: '未配置', state: 'plain' };
}

const TAB_LABEL: Record<string, string> = {
  overview: '总览', otel: 'OpenTelemetry', prometheus: 'Prometheus', logs: '日志 HTTP',
};

const TABS_EXTRA: [string, string][] = [['pipeline', '采集管道'], ['onboard', '接入自检'], ['pii', '数据脱敏']];

export default function DataSources() {
  // tab 进 URL：可深链、刷新不丢
  const [tab, setTab] = useHashTab('overview');
  const [pipe, setPipe] = useState<APipeline | null>(null);
  const [self, setSelf] = useState<{ ok?: number; results?: { protocol: string; target: string; ok: boolean; detail: string }[] } | null>(null);
  const [srcs, setSrcs] = useState<ADataSource[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, ASourceTest | 'pending'>>({});
  const [raw, setRaw] = useState<{ id: string; rows: ASourceRawRow[]; note: string; total?: number } | null>(null);
  const [rawLoading, setRawLoading] = useState(false);

  const load = useCallback(() => {
    setLoading(true); setErr(null);
    agentApi.dataSources()
      .then(r => setSrcs(r.sources ?? []))
      .catch(e => setErr(errText(e)))
      .finally(() => setLoading(false));
    agentApi.pipeline().then(setPipe).catch(() => {});
  }, []);
  useEffect(load, [load]);

  const test = async (id: string) => {
    setTests(t => ({ ...t, [id]: 'pending' }));
    try {
      const r = await agentApi.testDataSource(id);
      setTests(t => ({ ...t, [id]: r }));
      // 测试结果可能改变“最近同步”，顺手刷新一次列表
      load();
    } catch (e) {
      setTests(t => ({ ...t, [id]: { id, ok: false, latency_ms: 0, checked_at: Date.now(), detail: errText(e) } }));
    }
  };

  const openRaw = async (id: string) => {
    setRaw({ id, rows: [], note: '' });
    setRawLoading(true);
    try {
      const r = await agentApi.dataSourceRaw(id, 20);
      setRaw({ id, rows: r.rows ?? [], note: r.note, total: r.total });
    } catch (e) {
      setRaw({ id, rows: [], note: '读取失败：' + errText(e) });
    } finally {
      setRawLoading(false);
    }
  };

  const connected = srcs.filter(s => s.coverage > 0).length;
  const reachable = srcs.filter(s => s.last_test?.ok).length;
  const current = srcs.find(s => s.id === tab);

  return (
    <PageWrap>
      <TitleRow title="数据源" actions={
        <span className="dim" style={{ fontSize: 12 }}>只保留 3 类：OTel 链路、Prometheus 指标、HTTP 日志；不追求 Datadog 的集成数量</span>
      } />
      <TabRow
        tabs={[['overview', TAB_LABEL.overview], ...srcs.map(s => [s.id, s.name] as [string, string]), ...TABS_EXTRA]}
        value={tab} onChange={setTab} />

      {err && <div className="pad"><ErrorState msg={err} onRetry={load} /></div>}
      {loading && !srcs.length && <div className="pad"><SkeletonRows n={5} /></div>}

      {tab === 'pipeline' && (
        <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
          <div className="kpis" style={{ marginBottom: 10 }}>
            <Kpi label="接收 span" value={nf(pipe?.pipeline?.accepted_spans ?? 0)} foot="自启动累计" />
            <Kpi label="拒绝" value={nf(pipe?.pipeline?.rejected_spans ?? 0)} tone={(pipe?.pipeline?.rejected_spans ?? 0) > 0 ? 'warn' : 'neutral'} />
            <Kpi label="队列深度" value={nf(pipe?.pipeline?.queue_depth ?? 0)} foot={`上限 ${nf(Number(pipe?.config.queue_size ?? 0))}`} />
            <Kpi label="丢弃" value={nf(pipe?.pipeline?.dropped_spans ?? 0)} tone={(pipe?.pipeline?.dropped_spans ?? 0) > 0 ? 'bad' : 'neutral'} />
            <Kpi label="入站 QPS" value={nf(pipe?.pipeline?.ingest_qps ?? 0)} />
            <Kpi label="落盘延迟" value={`${(pipe?.pipeline?.flush_latency_ms ?? 0).toFixed(1)}ms`} />
          </div>
          <Card title="采集配置" sub="生效中的参数（进程级累计计数，重启归零）">
            <Table dense cols={[{ key: 'k', label: '参数' }, { key: 'v', label: '值' }]}
              rows={Object.entries(pipe?.config ?? {}).map(([k, v]) => ({ k, v: String(v) }))} />
          </Card>
        </div>
      )}

      {tab === 'onboard' && (
        <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
          <Card title="接入自检" sub="走真实 OTLP（HTTP protobuf+JSON+gzip，gRPC）发一条测试链路"
            right={<button className="btn btn-primary" onClick={async () => {
              try {
                const res = await fetch('/api/v1/ingest/selftest', { method: 'POST' });
                const j = await res.json();
                setSelf(j);
                toast(j.ok ? `自检通过 ${j.ok}/${(j.results ?? []).length}` : '自检有失败项');
              } catch (e) { toast('自检失败：' + errText(e)); }
            }}>跑一次自检</button>}>
            {!self ? (
              <div className="dim" style={{ fontSize: 13, lineHeight: 1.7 }}>
                1. 选择协议：Go/Node 用 OTLP/HTTP，Python/Java 用 OTLP/gRPC<br />
                2. 指向本服务：<code className="mono">{(srcs.find(s => s.id === 'otel')?.proto ?? 'OTLP/HTTP :14320')}</code><br />
                3. 点右上「跑一次自检」，验证解码 / 幂等 / 存储 / 查询全链路
              </div>
            ) : (
              <Table dense cols={[
                { key: 'protocol', label: '协议' },
                { key: 'target', label: '目标', render: r => <span className="mono">{String(r.target)}</span> },
                { key: 'ok', label: '结果', render: r => <Pill state={r.ok ? 'ok' : 'bad'}>{r.ok ? 'PASS' : 'FAIL'}</Pill> },
                { key: 'detail', label: '详情', render: r => <span className="mono" style={{ fontSize: 11 }}>{String(r.detail ?? '').slice(0, 90)}</span> },
              ]} rows={(self.results ?? []) as unknown as Record<string, unknown>[]} />
            )}
          </Card>
        </div>
      )}

      {tab === 'overview' && !!srcs.length && (
        <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
          <div className="kpis" style={{ marginBottom: 10 }}>
            <Kpi label="已接入" value={`${connected} / ${srcs.length}`} foot={reachable ? `另有 ${reachable} 个测通但无数据` : '覆盖率 > 0 才算接入'} />
            <Kpi label="信号覆盖" value={`${srcs.filter(s => s.coverage > 0).length} 类`} foot="链路 / 指标 / 日志" />
            <Kpi label="最近同步" value={srcs.some(s => s.last_sync_ms) ? ts(Math.max(...srcs.map(s => s.last_sync_ms))) : '—'} foot="来自真实入库水位" />
            <Kpi label="未配置" value={String(srcs.filter(s => !s.configured).length)} foot="填环境变量后可用" tone={srcs.some(s => !s.configured) ? 'warn' : 'neutral'} />
          </div>
          <Card title="接入清单" sub="点数据源名进入对应 tab，可单独测试连接、看原始数据">
            <Table<ADataSource> dense
              onRow={r => setTab(r.id)}
              cols={[
                { key: 'kind', label: '类型', render: r => <Pill state="plain">{r.kind}</Pill> },
                { key: 'name', label: '数据源', render: r => <b>{r.name}</b> },
                { key: 'proto', label: '协议', render: r => <span className="mono dim">{r.proto}</span> },
                { key: 'endpoint', label: '端点', render: r => <span className="mono">{r.endpoint || <span className="dim">未配置</span>}</span> },
                { key: 'coverage', label: '覆盖率', right: true, render: r => `${r.coverage}%` },
                { key: 'last_sync_ms', label: '最近同步', right: true, render: r => (r.last_sync_ms ? ts(r.last_sync_ms) : '—') },
                { key: 'id', label: '状态', render: r => { const st = stateOf(r); return <Pill state={st.state}>{st.label}</Pill>; } },
              ]}
              rows={srcs} />
          </Card>
        </div>
      )}

      {tab === 'pii' && (
        <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
          <PiiRulesCard />
        </div>
      )}

      {tab !== 'overview' && current && (
        <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
          <Card
            title={current.name}
            sub={current.note}
            right={<Pill state={stateOf(current).state}>{stateOf(current).label}</Pill>}
          >
            <dl className="kv" style={{ padding: 0 }}>
              <div style={{ display: 'contents' }}><dt>协议</dt><dd className="mono">{current.proto}</dd></div>
              <div style={{ display: 'contents' }}><dt>端点</dt><dd className="mono">{current.endpoint || <span className="dim">未配置</span>}</dd></div>
              <div style={{ display: 'contents' }}><dt>采集信号</dt><dd>{current.signals.join('、')}</dd></div>
              <div style={{ display: 'contents' }}><dt>覆盖率</dt><dd>{current.coverage}%</dd></div>
              <div style={{ display: 'contents' }}><dt>最近同步</dt><dd>{current.last_sync_ms ? ts(current.last_sync_ms) : '—'}</dd></div>
              {!current.configured && current.env_hint && (
                <div style={{ display: 'contents' }}><dt>如何接入</dt><dd className="mono dim">设置 {current.env_hint} 后重启</dd></div>
              )}
            </dl>
            <div className="row" style={{ gap: 8, marginTop: 10 }}>
              <button className="btn" onClick={() => test(current.id)} disabled={tests[current.id] === 'pending'}>
                {tests[current.id] === 'pending' ? '测试中…' : '测试连接'}
              </button>
              <button className="btn btn-ghost" onClick={() => openRaw(current.id)}>看原始数据</button>
            </div>
            <TestResult r={tests[current.id] ?? current.last_test} />
          </Card>
        </div>
      )}

      {raw && (
        <Drawer title={`${TAB_LABEL[raw.id] ?? raw.id} · 原始数据`} onClose={() => setRaw(null)} width={980}>
          {rawLoading ? <SkeletonRows n={6} /> : raw.rows.length === 0 ? (
            <Empty main="没有原始数据" why={raw.note || '该数据源尚未接入'} />
          ) : (
            <>
              <div className="dim" style={{ fontSize: 12, marginBottom: 8 }}>
                {raw.note}{typeof raw.total === 'number' ? ` · 窗口内共 ${raw.total} 条，显示前 ${raw.rows.length} 条` : ''}
              </div>
              <Table<ASourceRawRow> dense
                cols={[
                  { key: 'time_ms', label: '时间', render: r => <span className="mono dim">{ts(r.time_ms)}</span> },
                  { key: 'service', label: '服务', render: r => <b>{r.service}</b> },
                  { key: 'name', label: '名称', render: r => <span className="mono">{r.name}</span> },
                  { key: 'kind', label: '类型', render: r => <Pill state="plain">{r.kind}</Pill> },
                  { key: 'model', label: '模型', render: r => r.model || <span className="dim">—</span> },
                  { key: 'duration_ms', label: '耗时', right: true, render: r => `${r.duration_ms}ms` },
                  { key: 'status', label: '状态', render: r => <Pill state={r.status === 'error' ? 'warn' : 'ok'}>{r.status}</Pill> },
                  { key: 'attributes', label: '属性', render: r => (
                    <span className="mono dim ellipsis" style={{ fontSize: 11, display: 'block', maxWidth: 300 }}>
                      {Object.entries(r.attributes || {}).slice(0, 2).map(([k, v]) => `${k}=${String(v).slice(0, 28)}`).join('  ') || '—'}
                    </span>
                  ) },
                ]}
                rows={raw.rows} />
            </>
          )}
        </Drawer>
      )}
    </PageWrap>
  );
}

function TestResult({ r }: { r?: ASourceTest | 'pending' }) {
  if (!r) return null;
  if (r === 'pending') return <div className="dim" style={{ marginTop: 10, fontSize: 12 }}>正在连接…</div>;
  return (
    <div className="banner" style={{ marginTop: 10, display: 'flex', gap: 8, alignItems: 'flex-start', borderColor: r.ok ? 'var(--ok)' : 'var(--warn)' }}>
      <span style={{ color: r.ok ? 'var(--ok)' : 'var(--warn)', fontWeight: 700 }}>{r.ok ? '✓' : '✗'}</span>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 12.5 }}>{r.detail}</div>
        <div className="dim" style={{ fontSize: 11.5, marginTop: 2 }}>
          {ts(r.checked_at)}{r.latency_ms ? ` · 耗时 ${r.latency_ms}ms` : ''}
        </div>
        {r.hint && <div className="mono dim" style={{ fontSize: 11.5, marginTop: 4 }}>{r.hint}</div>}
      </div>
    </div>
  );
}
