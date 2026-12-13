// 对比结果（C3）：一个模型一列，并排列出 模型名 / 耗时 / token / 成本 / 输出或错误。
// 列高一致：外层 grid 默认 align-items:stretch，每列自己撑满同一行；
// 输出区 flex:1 + 各自滚动，所以某列输出很长也不会把别的列顶歪。
// 单列失败只影响它自己：ok=false 的列显示后端给的中文原因，不伪造输出。
import { Pill, ms, nf, usd, toast } from '../../ui';
import type { PlaygroundCompareItem } from './api';
import { copyText } from '../../lib/clipboard';

export function CompareResults({ items }: { items: PlaygroundCompareItem[] }) {
  return (
    <div data-testid="pg-compare-results"
      style={{ display: 'grid', gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))`, gap: 10, alignItems: 'stretch' }}>
      {items.map((it, i) => {
        const label = it.model || '默认模型';
        const out = it.output ?? '';
        return (
          <section key={`${label}-${i}`} data-testid={`pg-compare-col-${i}`}
            style={{
              display: 'flex', flexDirection: 'column', minWidth: 0,
              border: '1px solid var(--line)', borderRadius: 'var(--r)', background: 'var(--surface)',
            }}>
            <header className="row" style={{ gap: 6, padding: '4px 6px 4px 10px', borderBottom: '1px solid var(--line)', background: 'var(--surface-2)' }}>
              <b className="mono" title={label}
                style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</b>
              <span className="spacer" />
              <Pill state={it.ok ? 'ok' : 'bad'}>{it.ok ? 'ok' : '失败'}</Pill>
              <button className="btn btn-ghost" data-testid={`pg-compare-copy-${i}`} disabled={!it.ok || !out}
                title={!it.ok ? '这一列没有输出' : '复制这一列的输出'}
                onClick={() => { void copyText(out).then(ok => toast(ok ? `已复制 ${label} 的输出` : '复制失败：请手动选中输出')); }}>复制</button>
            </header>
            <div className="row" style={{ gap: 10, padding: '5px 10px', flexWrap: 'wrap', fontSize: 11.5, borderBottom: '1px solid var(--line)' }}>
              <span className="dim">耗时 <b className="tnum">{ms(Number(it.latency_ms ?? 0))}</b></span>
              <span className="dim">Token <b className="tnum">{nf(Number(it.usage?.input_tokens ?? 0))} 入 / {nf(Number(it.usage?.output_tokens ?? 0))} 出</b></span>
              <span className="dim">成本 <b className="tnum">{usd(Number(it.cost_usd ?? 0))}</b></span>
            </div>
            {(it.warnings ?? []).length > 0 && (
              <div style={{ padding: '5px 10px', borderBottom: '1px solid var(--line)' }}>
                {(it.warnings ?? []).map((w, k) => (
                  <div key={k} className="row" style={{ gap: 6, fontSize: 12, marginBottom: 2, alignItems: 'flex-start' }}>
                    <Pill state="warn">warnings</Pill><span>{w}</span>
                  </div>
                ))}
              </div>
            )}
            {it.ok ? (
              <pre className="mono" style={{
                flex: 1, minHeight: 60, maxHeight: 360, overflow: 'auto', margin: 0, padding: '8px 10px',
                fontSize: 12, lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
              }}>{out || '(空返回)'}</pre>
            ) : (
              <div data-testid={`pg-compare-error-${i}`}
                style={{ flex: 1, minHeight: 60, padding: '8px 10px', fontSize: 12, color: 'var(--bad-text)', wordBreak: 'break-word' }}>
                {it.error || '模型调用失败（后端没给原因）'}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
