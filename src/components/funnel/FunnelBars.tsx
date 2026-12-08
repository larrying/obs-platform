// 横向漏斗：每一步一条，条宽 = count / total（满格 = 进入漏斗的全部链路），
// 条下方一行是「count · 相对上一步 x% · 相对首步 y%」。
//
// 颜色按步序做色相渐变（model.ts:stepGradient），不用品牌色深浅区分 —— 深色主题下
// 同一色系的深浅档会被压成一片，看不出「这是第几步」。
//
// 整步包成一个 button：点哪一步，右侧就列哪一步的链路（键盘 Tab 也能走到）。
import { nf } from '../../ui';
import type { FunnelStepResult } from './funnelApi';
import { barWidthPct, pct1, prevStepPct, stepGradient } from './model';

export function FunnelBars({ steps, total, selected, onSelect }: {
  steps: FunnelStepResult[];
  /** 进入漏斗的链路数（= steps[0].count）；条形宽度按它归一。 */
  total: number;
  selected: number;
  onSelect: (index: number) => void;
}) {
  const counts = steps.map(s => s.count);
  return (
    <div className="flex min-h-0 flex-1 flex-col" style={{ gap: 14, overflowY: 'auto' }} data-testid="funnel-bars">
      {steps.map((step, i) => {
        const width = barWidthPct(step.count, total);
        const on = i === selected;
        return (
          <button
            key={i}
            type="button"
            data-testid={`funnel-step-${i}`}
            aria-pressed={on}
            title={`第 ${i + 1} 步 · ${step.name} · filter: ${step.filter || '（无）'}`}
            onClick={() => onSelect(i)}
            style={{
              display: 'block',
              width: '100%',
              textAlign: 'left',
              padding: '6px 10px 6px 8px',
              border: 0,
              borderLeft: `2px solid ${on ? 'var(--primary)' : 'transparent'}`,
              background: on ? 'var(--surface-2)' : 'transparent',
              borderRadius: 'var(--r)',
              cursor: 'pointer',
            }}
          >
            <div className="row" style={{ gap: 8, minWidth: 0 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600, whiteSpace: 'nowrap' }}>
                {i + 1}. {step.name || '未命名'}
              </span>
              <span
                className="sg-mono dim"
                title={step.filter}
                style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              >
                {step.filter || '（无 filter）'}
              </span>
            </div>
            {/* 轨道满格 = total；实心条宽 = count / total × 100%（见 model.ts:barWidthPct） */}
            <div
              style={{
                height: 26,
                marginTop: 4,
                background: 'var(--surface-2)',
                borderRadius: 3,
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  width: `${width}%`,
                  height: '100%',
                  background: stepGradient(i, steps.length),
                  borderRadius: 3,
                  transition: 'width .18s ease-out',
                }}
              />
            </div>
            <div className="dim" style={{ fontSize: 12, marginTop: 3, fontVariantNumeric: 'tabular-nums' }}>
              {nf(step.count)} 条 · 相对上一步 {pct1(prevStepPct(counts, i))} · 相对首步 {pct1(step.conversion * 100)}
            </div>
          </button>
        );
      })}
    </div>
  );
}
