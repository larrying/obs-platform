// 链路漏斗（/traces/funnel）：多步漏斗 —— 每一步多少链路进入、转化率多少。
//
// 版式（docs/design-namespace.md §6）：
//   标题行（TitleRow）+ 工具条一行 40px（步骤编辑器 + 运行）
//   + 主体两栏：左 = 横向漏斗条（宽按 count 比例），右 = 选中那一步的链路列表。
//
// 数字口径全部来自 GET /api/v1/traces/funnel（server/internal/api/funnel_api.go）：
//   total        = 进入漏斗的链路数 = 第 1 步 count
//   count[i]     = 走到第 i 步的链路数（同一 trace，按 steps 顺序逐步收窄 → 单调不增）
//   conversion[i]= count[i] / count[0]（后端保留 3 位）
//   条形宽度      = count[i] / total × 100%（model.ts:barWidthPct）
// 前端不补 0、不估比例：接口没给就是没有，宁可空态也不画一根假柱子。
//
// 草稿与已提交两份 steps：编辑器里改字不重取（一边打字一边发请求会把后端扫成筛子，
// 屏幕上的数字也会说不清对应哪套 filter），点「运行」才把草稿提交成查询。
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useGlobalWin } from '../hooks';
import { EmptyBlock, FailureLine, nf, SkeletonRows, TitleRow, winLabel, winToRange } from '../ui';
import { FunnelBars } from '../components/funnel/FunnelBars';
import { FunnelStepEditor } from '../components/funnel/FunnelStepEditor';
import { FunnelTraces } from '../components/funnel/FunnelTraces';
import { useFunnel } from '../components/funnel/useFunnel';
import { agentApi } from '../data/agentApi';
import type { FunnelStepInput } from '../components/funnel/funnelApi';

/** 首次进入的示例步骤：与后端错误提示里的例子一致（改成自己环境的服务名即可运行）。 */
const DEFAULT_STEPS: FunnelStepInput[] = [
  { name: '入口', filter: 'service:api-gateway' },
  { name: '调支付', filter: 'service:payment-service' },
];

export default function TracesFunnel() {
  const nav = useNavigate();
  const [win] = useGlobalWin('6h');
  const range = useMemo(() => winToRange(win), [win]);
  const [draft, setDraft] = useState<FunnelStepInput[]>(DEFAULT_STEPS);
  const [submitted, setSubmitted] = useState<FunnelStepInput[]>(DEFAULT_STEPS);
  const query = useMemo(() => ({ steps: submitted, range }), [submitted, range]);
  const { data, loading, slow, error, retry } = useFunnel(query);
  const [selected, setSelected] = useState(0);

  // 首次进入用**当前窗口里真实存在的两个服务**做默认步骤。
  // 写死 service:api-gateway 的话，多数环境打开就是空漏斗（我们的演示数据里根本没有这个服务），
  // 用户会以为功能坏了。拉不到就保持原示例步骤，不阻塞页面。
  const [booted, setBooted] = useState(false);
  useEffect(() => {
    if (booted) return;
    setBooted(true);
    agentApi.breakdown(win, 'service')
      .then(r => {
        const top = (r.rows ?? [])
          .filter(x => x.key && x.key !== '(unknown)' && x.key !== '-')
          .slice(0, 2)
          .map(x => x.key as string);
        if (top.length === 0) return;
        // 两个及以上服务：服务 A → 服务 B；
        // 只有一个服务时（演示/单服务环境常见）：入口 → 该服务里的 LLM 调用（kind:llm），
        // 保证第二步一定比第一步窄，漏斗不会退化成两根等长的柱子。
        const next: FunnelStepInput[] =
          top.length >= 2
            ? top.slice(0, 2).map((svc, i) => ({ name: i === 0 ? '入口' : '下一步', filter: `service:${svc}` }))
            : [
                { name: '入口', filter: `service:${top[0]}` },
                { name: 'LLM 调用', filter: `service:${top[0]} kind:llm` },
              ];
        setDraft(next);
        setSubmitted(next);
      })
      .catch(() => { /* 拉不到就保持示例步骤 */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const steps = data?.steps ?? [];
  const total = data?.total ?? 0;
  const selIndex = steps.length === 0 ? 0 : Math.min(selected, steps.length - 1);
  const dirty = JSON.stringify(draft) !== JSON.stringify(submitted);
  const initialLoading = loading && !data;

  return (
    <div className="page sg-page" data-testid="funnel-page">
      <TitleRow
        title={<span className="sg-title">链路漏斗</span>}
        actions={
          <span className="sg-sub">
            {error
              ? '计算失败（见下方原因）'
              : initialLoading
                ? '计算中…'
                : `窗口 ${winLabel(win)} · ${nf(total)} 条进入漏斗${dirty ? ' · 步骤已改动，点「运行」生效' : ''}`}
          </span>
        }
      />

      <FunnelStepEditor steps={draft} onChange={setDraft} onRun={() => setSubmitted(draft)} running={loading} />

      <div style={{ display: 'flex', flex: 1, minHeight: 0, gap: 12, padding: 12, overflow: 'hidden' }}>
        <div
          className="sg-panel"
          style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
        >
          <div className="sg-panel-h" style={{ flex: '0 0 auto' }}>
            <span style={{ fontWeight: 600 }}>漏斗</span>
            <span className="sg-sub" style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              条宽 = 第 i 步链路数 / 第 1 步链路数；同一条 trace 按步骤顺序逐步收窄
            </span>
          </div>

          {/* 失败时只报错，不拿上一次的漏斗顶在新步骤下面（数字会对不上 filter） */}
          {error && (
            <div style={{ padding: 8 }}>
              <FailureLine
                failure={error}
                subject="漏斗计算"
                endpoint="GET /api/v1/traces/funnel"
                example="第 2 步的 filter"
                onRetry={retry}
                testId="funnel-error"
              />
            </div>
          )}

          {!error && initialLoading && (slow
            ? <div style={{ padding: 8 }}><SkeletonRows n={3} rowH={54} /></div>
            : <div style={{ minHeight: 160 }} />)}

          {!error && data && total === 0 && (
            <EmptyBlock
              title="窗口内没有链路进入漏斗"
              desc={`第 1 步的 filter 是「${submitted[0]?.filter || '空'}」，本窗口内没有任何链路命中它。改成自己环境里的服务名（可从链路页复制 service:<服务名>），或换个更长的窗口。`}
              action={<button className="btn btn-primary" onClick={retry}>重试</button>}
              testId="funnel-empty"
            />
          )}

          {!error && data && total > 0 && (
            <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
              <FunnelBars steps={steps} total={total} selected={selIndex} onSelect={setSelected} />
            </div>
          )}
        </div>

        <div
          className="sg-panel"
          style={{ flex: '0 0 460px', minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
        >
          <FunnelTraces
            step={steps[selIndex] ?? null}
            index={selIndex}
            onOpen={id => nav('/trace/' + encodeURIComponent(id))}
          />
        </div>
      </div>
    </div>
  );
}
