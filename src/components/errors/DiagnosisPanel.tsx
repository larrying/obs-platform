// 自动诊断：规则引擎 + 根因分析。
//
// 这块原来挂在错误列表页的卡片标题上（列表页只有一张表，标题却叫「自动诊断」），
// 现在移到错误详情：用户点进一个问题才需要判断「为什么」，列表页只做分组与排序。
// 内容全部取自 /problems/{id} 的 root_cause 与窗口统计，没有任何前端推断。
import { useNavigate } from 'react-router-dom';
import type { AProblem, ARootCause } from '../../data/agentApi';
import { ms, nf, Pill } from '../../ui';

export interface DiagnosisStats {
  /** 窗口内失败 span 数（/problems/{id} 的 errors 汇总） */
  errors: number;
  /** 上报的异常聚类数 */
  clusters: number;
  /** 采样链路数 */
  traces: number;
  /** 受影响服务的 P95（没有拆分时传 0，前端不显示） */
  p95: number;
}

export function DiagnosisPanel({ problem: p, rc, queries, stats }: {
  problem: AProblem;
  rc: ARootCause;
  queries: Record<string, string>;
  stats: DiagnosisStats;
}) {
  const nav = useNavigate();
  const chain = (rc.path ?? []).filter(n => n && n.name);
  const hypotheses = rc.hypotheses ?? [];
  const evidence = Array.isArray(rc.evidence) ? (rc.evidence as string[]) : [];
  const drills = rc.drills ?? Object.entries(queries).map(([label, query]) => ({ label, query }));

  return (
    <div data-testid="diagnosis-panel">
      <div className="row" style={{ gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
        <Pill state={rc.confidence != null && rc.confidence >= 0.6 ? 'bad' : 'plain'}>自动诊断</Pill>
        {rc.confidence != null && <span className="dim" style={{ fontSize: 11.5 }}>置信度 {(rc.confidence * 100).toFixed(0)}%</span>}
        {rc.symptom && <span className="dim" style={{ fontSize: 11.5 }}>症状 · {rc.symptom}</span>}
        {rc.root_entity && <span className="dim" style={{ fontSize: 11.5 }}>根因实体 · {rc.root_entity.type} / {rc.root_entity.name}</span>}
      </div>
      <div style={{ fontSize: 13, lineHeight: 1.65 }}>
        {rc.summary ?? p.root_cause ?? '规则引擎还没有给出结论：窗口内没有命中任何诊断规则。'}
      </div>

      {chain.length > 0 && (
        <div className="rc-chain" style={{ marginTop: 10 }}>
          {chain.map((n, i) => (
            <div key={i} className={'rc-node' + (n.state === 'root' ? ' root' : n.state === 'impacted' ? ' bad' : '')}>
              <span className="rc-type">{n.type}</span>
              <span className="rc-name mono">{n.name}</span>
              {n.errors ? <span className="rc-meta">{n.errors} 错误</span> : null}
              {n.ms ? <span className="rc-meta">{ms(n.ms)}</span> : null}
              {n.state === 'root' && <Pill state="bad">根因</Pill>}
            </div>
          ))}
        </div>
      )}

      {hypotheses.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <div className="dim" style={{ fontSize: 11.5, marginBottom: 2 }}>根因候选（按置信度排序，可下钻验证）</div>
          {hypotheses.map(h => (
            <div key={h.rank} className="hyp">
              <div className="hyp-head">
                <span className="hyp-rank">{h.rank}</span>
                <span className="hyp-title">{h.title}</span>
                <span className="hyp-conf" title="置信度">
                  <i style={{ width: `${Math.round((h.confidence ?? 0) * 100)}%` }} />
                  <b>{((h.confidence ?? 0) * 100).toFixed(0)}%</b>
                </span>
              </div>
              <div className="hyp-detail">{h.detail}</div>
              <div className="row" style={{ gap: 6, marginTop: 6 }}>
                {h.trace_id && <button className="linkbtn" style={{ height: 24, fontSize: 11.5 }}
                  onClick={() => nav('/trace/' + h.trace_id + (h.span_id ? '?span=' + h.span_id : ''))}>看样例链路</button>}
                {h.query && <button className="linkbtn" style={{ height: 24, fontSize: 11.5 }}
                  onClick={() => nav('/traces?filter=' + encodeURIComponent(h.query!))}>下钻 <span className="mono">{h.query}</span></button>}
              </div>
            </div>
          ))}
        </div>
      )}

      <div style={{ marginTop: 10 }}>
        <div className="dim" style={{ fontSize: 11.5, marginBottom: 2 }}>证据</div>
        {evidence.length > 0 ? (
          <ul className="rc-evidence">
            {evidence.map((e, i) => <li key={i}>{e}</li>)}
          </ul>
        ) : (
          <dl className="kv" style={{ padding: 0 }}>
            <dt>窗口失败 span</dt><dd className="mono">{nf(stats.errors)}</dd>
            <dt>异常聚类</dt><dd className="mono">{stats.clusters}</dd>
            <dt>采样链路</dt><dd className="mono">{stats.traces}</dd>
            {stats.p95 > 0 && <><dt>受影响服务 P95</dt><dd className="mono">{ms(stats.p95)}</dd></>}
          </dl>
        )}
      </div>

      {drills.length > 0 && (
        <div className="row" style={{ gap: 6, marginTop: 10, flexWrap: 'wrap' }}>
          {drills.map(d => (
            <button key={d.label} className="linkbtn" style={{ height: 24, fontSize: 11.5 }}
              onClick={() => nav('/traces?filter=' + encodeURIComponent(d.query))}>
              {d.label} · <span className="mono">{d.query}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
