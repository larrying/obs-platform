// 容器（/containers）：真实容器清单，数据来自 ComponentSpec container/kubernetes 实例端点。
//
// 本平台不存指标：后端查公司已有采集系统（Prometheus 协议）的 container_* 指标，我们只查询。
// 因此这一页上没有任何示例数据 / 合成序列：
//   · dense 表格一行 = ComponentInstance 的一项（容器/namespace/workload/节点/CPU/内存/重启/状态）；
//   · 搜索 + namespace/workload 下拉（选项从当前返回的行去重，不写死）在客户端过滤；
//     过滤放在客户端是因为下拉选项必须看到「全部行」才知道有哪些取值，服务端过滤会把选项一起掐掉；
//   · 透视矩阵 = 按 namespace × node 聚合的 count / Σcpu_cores / Σmem_bytes（纯函数在
//     src/components/containers/model.ts: pivotContainers，主线可手算复算）；
//   · 散点图 = 一点一行，X = cpu_cores、Y = mem_bytes（轴上限 niceMax / niceMaxBytes，见同文件）；
//   · 点行 → 抽屉（URL ?activeId=），抽屉里的对比条 = 本行 vs 同 namespace 中位数 vs 全体中位数。
//
// 版式（docs/product/ui-review.md R6）：标题行 44 + 工具条一行 40（搜索 280 / 两个下拉 / 刷新 / 时间窗）
// 就见到表头；表头 32、行 28（见 ContainerTable.tsx）；透视与散点合并成一张面板里的两个
// ≤260px 紧凑区块，不再各自套一张带标题 + 副标题的大卡片。
//
// 四态（docs/design-namespace.md §3.4）：
//   骨架屏（>800ms 才出现）/ 一行黄条错误（503 = 指标数据源未配置：请设置 PROM_URL，保留上次结果）/
//   一行空态（一个可执行动作）/ 正常。接口没上线（404）时也只报错，不填占位数据。
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useAutoRefresh, useGlobalWin, useUrlState } from '../hooks';
import { Kpi, Pill, TitleRow, winToRange } from '../ui';
import { ContainerPivot, type PivotPick } from '../components/containers/ContainerPivot';
import { ContainerScatter } from '../components/containers/ContainerScatter';
import { ContainerTable } from '../components/containers/ContainerTable';
import { ContainerDrawer } from '../components/containers/ContainerDrawer';
import { ContainersEmpty, ContainersError, ContainersSkeleton } from '../components/containers/ContainersStates';
import { fmtBytes, fmtCores } from '../components/containers/format';
import { distinctValues, filterContainers, pivotContainers, rowsNamed, statusHealth, sumOf, type ContainerRow } from '../components/containers/model';
import { useContainers } from '../components/containers/useContainers';
import { RelatedDashboards } from '../components/infra/RelatedDashboards';

/** 页内紧凑区块头：28px，一行（标题 + 一句口径/维度说明），没有副标题行。 */
function BlockHead({ title, note, first = false, right }: { title: string; note: string; first?: boolean; right?: ReactNode }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        height: 28,
        padding: '0 10px',
        background: 'var(--surface-2)',
        borderTop: first ? 0 : '1px solid var(--line)',
        borderBottom: '1px solid var(--line)',
        fontSize: 12,
        fontWeight: 600,
        color: 'var(--t2)',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
      }}
    >
      <span style={{ flex: '0 0 auto' }}>{title}</span>
      <span className="sg-sub" style={{ fontWeight: 400, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{note}</span>
      <span className="spacer" />
      {right}
    </div>
  );
}

export default function Containers() {
  const nav = useNavigate();
  const { name } = useParams();
  const [win, setWin] = useGlobalWin('6h');
  // 搜索/下拉/抽屉都写进 URL：刷新不丢、复制链接能还原、后退可回（同其他列表页）。
  const [u, setU] = useUrlState({ q: '', ns: '', workload: '', activeId: '' });
  const tick = useAutoRefresh(15_000);
  const range = useMemo(() => winToRange(win), [win]);
  const params = useMemo(() => ({ from: range.from, to: range.to }), [range.from, range.to]);
  const { data, loading, slow, error, retry } = useContainers(params, tick);
  // 透视格子的筛选只在页内（不进 URL）：它是「点一下看看这一格」的临时视角。
  const [pick, setPick] = useState<PivotPick | null>(null);

  // 旧深链 /containers/<name>（main.tsx 仍注册着这条路由，本车道不能改 main.tsx）：
  // 搬家到抽屉形式，页面只保留一套详情视图。
  useEffect(() => {
    if (!name) return;
    nav(`/containers?win=${encodeURIComponent(win)}&activeId=${encodeURIComponent(name)}`, { replace: true });
  }, [name, nav, win]);

  const rows = data?.rows ?? [];
  const filtered = useMemo(
    () => filterContainers(rows, { q: u.q, namespace: u.ns, workload: u.workload }),
    [rows, u.q, u.ns, u.workload],
  );
  const tableRows = useMemo(
    () => (pick ? filtered.filter(r => r.namespace === pick.namespace && r.node === pick.node) : filtered),
    [filtered, pick],
  );
  const pivot = useMemo(() => pivotContainers(filtered), [filtered]);
  const nsOptions = useMemo(() => distinctValues(rows, 'namespace'), [rows]);
  const workloadOptions = useMemo(() => distinctValues(rows, 'workload'), [rows]);

  const activeId = u.activeId || name || '';
  // 同名容器可能有多行（见 model.ts: rowKey）：抽屉按第一行展示并在抽屉里说明同名数量。
  const active = activeId ? rowsNamed(rows, activeId)[0] ?? null : null;

  const open = (row: ContainerRow) => setU({ activeId: row.name });
  const close = () => {
    setU({ activeId: '' });
    // 旧 /containers/<name> 进来的链接：关抽屉要把路径也改回 /containers
    if (name) nav('/containers', { replace: true });
  };
  const openHost = (node: string) => nav('/hosts/' + encodeURIComponent(node));
  const openLogs = (row: ContainerRow) => nav('/logs?q=' + encodeURIComponent(row.name));
  const openTraces = (row: ContainerRow) => nav('/apm/traces?filter=' + encodeURIComponent('service:' + (row.workload || row.name)));

  const filteredByAnything = Boolean(u.q.trim() || u.ns || u.workload || pick);
  const clearAll = () => { setU({ q: '', ns: '', workload: '' }); setPick(null); };

  // 合计口径与透视表一致：只累加接口给了数值的行，缺失数单独记下来（missing），直接写进 foot。
  const cpuTotal = sumOf(filtered, r => r.cpu_cores);
  const memTotal = sumOf(filtered, r => r.mem_bytes);
  const restarts = sumOf(filtered, r => r.restarts);
  const health = { ok: 0, warn: 0, bad: 0, nodata: 0 };
  for (const r of filtered) health[statusHealth(r.status)] += 1;

  const source = data?.source || 'prometheus';
  const initialLoading = !data && !error;

  return (
    <div className="page sg-page" data-testid="containers-page">
      <TitleRow
        title={<span className="row sg-title" style={{ gap: 8 }}>容器{data ? <Pill state="plain">{source}</Pill> : null}</span>}
        actions={
          <div className="row" style={{ gap: 8 }}>
            <span className="sg-sub">
              {data
                ? `${tableRows.length} / ${data.total} 个容器`
                : error ? '数据不可用（见下方原因）' : '加载中…'}
            </span>
            <RelatedDashboards
              kind="container"
              component="kubernetes"
              win={win}
              label="Kubernetes"
            />
          </div>
        }
      />

      {/* 工具条：一行 40px 不换行（搜索 280 定宽 + namespace/workload 下拉 + 刷新） */}
      <div
        className="queryrow sg-toolbar"
        style={{ height: 40, minHeight: 40, padding: '0 12px', flexWrap: 'nowrap', rowGap: 0 }}
      >
        <input
          className="input"
          data-testid="containers-search"
          value={u.q}
          placeholder="搜索容器 / namespace / workload / 节点"
          aria-label="搜索容器"
          onChange={e => setU({ q: e.target.value })}
          style={{ width: 280, flex: '0 0 280px', height: 28, fontSize: 12.5 }}
        />
        <select
          className="input"
          data-testid="containers-ns"
          aria-label="namespace 筛选"
          value={u.ns}
          onChange={e => setU({ ns: e.target.value })}
          style={{ width: 152, flex: '0 0 152px', height: 28, fontSize: 12.5 }}
        >
          <option value="">namespace：全部（{nsOptions.length}）</option>
          {nsOptions.map(v => <option key={v} value={v}>{v}</option>)}
        </select>
        <span data-testid="containers-workload" style={{ display: 'contents' }}>
          <select
            className="input"
            data-testid="containers-workload-metadata"
            aria-label="workload 筛选"
            value={u.workload}
            onChange={e => setU({ workload: e.target.value })}
            style={{ width: 168, flex: '0 0 168px', height: 28, fontSize: 12.5 }}
          >
            <option value="">workload：全部（{workloadOptions.length}）</option>
            {workloadOptions.map(v => <option key={v} value={v}>{v}</option>)}
          </select>
        </span>
        {pick && (
          <button
            className="sg-btn"
            onClick={() => setPick(null)}
            title="清除透视矩阵筛选（列表恢复全部行）"
          >
            透视：{pick.namespace} @ {pick.node} ✕
          </button>
        )}
        {(u.q.trim() || u.ns || u.workload) && <button className="sg-btn" onClick={() => { setU({ q: '', ns: '', workload: '' }); }}>清除筛选</button>}
        <button className="sg-btn" data-testid="containers-refresh" onClick={retry} disabled={loading} title="重新查询（时间窗锚点刷新到现在，时间范围在顶栏切换）">
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>

      <div className="pad fill" style={{ overflow: 'auto', padding: 8 }}>
        {/* 失败时保留上一次成功结果：错误条就地插在上方，列表不被清空（§3.4） */}
        {error && <ContainersError failure={error} onRetry={retry} />}
        {initialLoading && slow && <ContainersSkeleton />}
        {initialLoading && !slow && <div style={{ minHeight: 160 }} />}

        {data && (
          <>
            {/* 空态时不出 KPI 条：一排 0 会被读成「资源用量为 0」 */}
            {filtered.length > 0 && (
              <div className="kpis" style={{ marginBottom: 8 }}>
                <Kpi label="容器" value={String(filtered.length)} foot={`接口 total ${data.total}`} />
                <Kpi
                  label="运行中"
                  value={String(health.ok)}
                  foot={`pending ${health.warn} · terminated ${health.bad} · unknown ${health.nodata}`}
                  tone={health.bad ? 'bad' : health.warn ? 'warn' : 'neutral'}
                />
                <Kpi
                  label="重启合计"
                  value={String(restarts.sum)}
                  tone={restarts.sum ? 'warn' : 'neutral'}
                  foot={`接口 restarts 求和${restarts.missing ? ` · ${restarts.missing} 个缺值不计入` : ''}`}
                />
                <Kpi
                  label="CPU 合计"
                  value={`${fmtCores(cpuTotal.sum)} 核`}
                  foot={`内存合计 ${fmtBytes(memTotal.sum)}${cpuTotal.missing ? ` · ${cpuTotal.missing} 个缺 CPU 指标` : ''}`}
                />
              </div>
            )}

            {/* 表格直接铺在面板里：页头已经写了「容器」与容器数，不再用卡片标题 + 副标题重复一遍 */}
            <div className="sg-panel">
              {filtered.length === 0 ? (
                <ContainersEmpty
                  main={filteredByAnything ? '没有匹配的容器' : '当前窗口没有容器'}
                  why={filteredByAnything
                    ? '搜索词与 namespace/workload 下拉同时生效；清空它们就能看到全部容器。'
                    : '这个时间范围内 Prometheus 没有返回 container_* 序列。换个时间范围，或确认采集端（cAdvisor / kubelet）正在上报。'}
                  action={filteredByAnything
                    ? <button className="btn btn-primary" onClick={clearAll}>清空筛选</button>
                    : <button className="btn btn-primary" onClick={() => setWin('24h')}>看最近 24 小时</button>}
                />
              ) : tableRows.length === 0 ? (
                <ContainersEmpty
                  main="这一格没有容器"
                  why={`透视筛选「${pick?.namespace} @ ${pick?.node}」在当前搜索结果里没有行。`}
                  action={<button className="btn btn-primary" onClick={() => setPick(null)}>清除透视筛选</button>}
                />
              ) : (
                <ContainerTable rows={tableRows} activeId={activeId} onOpen={open} onOpenHost={openHost} />
              )}
            </div>

            {/* 透视 + 散点：同一张面板里上下两个紧凑区块（各 ≤260px），不再各占一张大卡片 */}
            {filtered.length > 0 && (
              <div className="sg-panel" style={{ marginTop: 8 }}>
                <BlockHead
                  first
                  title="透视矩阵"
                  note={`${pivot.rows.length} namespace × ${pivot.nodes.length} 节点 · 点格子筛选列表`}
                />
                <div style={{ maxHeight: 232, overflow: 'auto' }}>
                  <ContainerPivot pivot={pivot} pick={pick} onPick={setPick} />
                </div>
                <BlockHead
                  title="散点图"
                  note="一点 = 一个容器（X 轴 CPU 核、Y 轴内存，颜色 = 状态）"
                />
                <div style={{ maxHeight: 232, overflow: 'auto' }}>
                  <ContainerScatter rows={filtered} activeId={activeId} onOpen={open} />
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {activeId && (
        <ContainerDrawer
          row={active}
          requestedName={activeId}
          all={rows}
          onClose={close}
          onOpenHost={openHost}
          onOpenLogs={openLogs}
          onOpenTraces={openTraces}
        />
      )}
    </div>
  );
}
