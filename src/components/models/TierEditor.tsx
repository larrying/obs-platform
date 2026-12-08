// 分档编辑器（对齐 Langfuse pricingTiers，最多 3 档）。
// 契约：最后一档永远是尾部档（up_to_tokens=null，界面上显示"不限"），
// 前面的档必须写出上限且严格递增 —— 后端 cost.Model.Validate 也是这么要求的，
// 前端先拦一道，省一次 400。
import type { ModelTier } from './modelApi';

export interface TierDraft {
  /** 空串 = 尾部档（提交时转成 null） */
  upTo: string;
  input: string;
  output: string;
}

export const MAX_TIERS = 3;

export const emptyTier = (): TierDraft => ({ upTo: '', input: '', output: '' });

/** 加档时把原尾部档顶成有上限档：给它一个可改的默认上限，不填就没法保存。 */
function suggestUpTo(tiers: TierDraft[]): string {
  const bounded = tiers.map(t => Number(t.upTo)).filter(n => Number.isFinite(n) && n > 0);
  if (bounded.length === 0) return '128000';
  return String(Math.max(...bounded) * 2);
}

export function addTier(tiers: TierDraft[]): TierDraft[] {
  if (tiers.length >= MAX_TIERS) return tiers;
  const next = tiers.map(t => ({ ...t }));
  const tail = next[next.length - 1];
  if (tail && !tail.upTo.trim()) tail.upTo = suggestUpTo(next);
  // 新档接在尾部：它继承上一档的单价，改价只改要改的那档
  const last = next[next.length - 1];
  next.push({ upTo: '', input: last?.input ?? '', output: last?.output ?? '' });
  return next;
}

export function removeTier(tiers: TierDraft[], index: number): TierDraft[] {
  if (tiers.length <= 1) return tiers;
  const next = tiers.filter((_, i) => i !== index).map(t => ({ ...t }));
  // 删掉的是尾部档时，新的尾部档要把上限清空，否则整份定义会缺 tail 而保存失败
  const tail = next[next.length - 1];
  if (tail) tail.upTo = '';
  return next;
}

/** 解析校验：返回第一条问题描述，空串表示可以提交。 */
export function tierProblem(tiers: TierDraft[]): string {
  if (tiers.length > MAX_TIERS) return `最多 ${MAX_TIERS} 档`;
  // 一行都没填 = 不分档（新建定义的默认状态），不是错误
  if (tiers.every(t => t.upTo.trim() === '' && t.input.trim() === '' && t.output.trim() === '')) return '';
  let prev = 0;
  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i];
    const tail = i === tiers.length - 1;
    const priceIn = t.input.trim() === '' ? NaN : Number(t.input);
    const priceOut = t.output.trim() === '' ? NaN : Number(t.output);
    if (!Number.isFinite(priceIn) || priceIn < 0) return `第 ${i + 1} 档输入价无效`;
    if (!Number.isFinite(priceOut) || priceOut < 0) return `第 ${i + 1} 档输出价无效`;
    if (tail) {
      if (t.upTo.trim()) return '最后一档必须"不限"（up_to_tokens=null）';
      continue;
    }
    const upTo = Number(t.upTo);
    if (!Number.isFinite(upTo) || upTo <= 0) return `第 ${i + 1} 档需要大于 0 的 token 上限`;
    if (upTo <= prev) return `第 ${i + 1} 档的 token 上限要大于上一档`;
    prev = upTo;
  }
  return '';
}

export function toTiers(tiers: TierDraft[]): ModelTier[] | undefined {
  const rows = tiers.filter(t => t.input.trim() !== '' || t.output.trim() !== '' || t.upTo.trim() !== '');
  if (rows.length === 0) return undefined;
  return rows.map((t, i) => ({
    up_to_tokens: i === rows.length - 1 ? null : Number(t.upTo),
    input: Number(t.input || 0),
    output: Number(t.output || 0),
  }));
}

export function fromTiers(tiers: ModelTier[] | undefined): TierDraft[] {
  if (!tiers || tiers.length === 0) return [emptyTier()];
  return tiers.map(t => ({
    upTo: t.up_to_tokens === null || t.up_to_tokens === undefined ? '' : String(t.up_to_tokens),
    input: String(t.input),
    output: String(t.output),
  }));
}

export function TierEditor({ tiers, onChange }: { tiers: TierDraft[]; onChange: (t: TierDraft[]) => void }) {
  const patch = (i: number, p: Partial<TierDraft>) => onChange(tiers.map((t, j) => (j === i ? { ...t, ...p } : t)));
  return (
    <div data-testid="models-tiers" className="stack" style={{ gap: 6 }}>
      {tiers.map((t, i) => {
        const tail = i === tiers.length - 1;
        return (
          <div className="row" key={i} style={{ gap: 6 }}>
            <span className="dim" style={{ width: 42, fontSize: 11.5 }}>第 {i + 1} 档</span>
            <input
              className="input tnum"
              style={{ width: 110, textAlign: 'right' }}
              value={tail ? '' : t.upTo}
              disabled={tail}
              placeholder={tail ? '不限（尾档）' : '如 128000'}
              aria-label={`第 ${i + 1} 档 token 上限`}
              onChange={e => patch(i, { upTo: e.target.value })}
            />
            <span className="dim" style={{ fontSize: 11.5 }}>token ≤</span>
            <input
              className="input tnum"
              style={{ width: 84, textAlign: 'right' }}
              value={t.input}
              placeholder="输入 $"
              aria-label={`第 ${i + 1} 档输入价`}
              onChange={e => patch(i, { input: e.target.value })}
            />
            <input
              className="input tnum"
              style={{ width: 84, textAlign: 'right' }}
              value={t.output}
              placeholder="输出 $"
              aria-label={`第 ${i + 1} 档输出价`}
              onChange={e => patch(i, { output: e.target.value })}
            />
            {tiers.length > 1 && (
              <button className="btn btn-ghost" style={{ height: 26 }} onClick={() => onChange(removeTier(tiers, i))}>
                删档
              </button>
            )}
          </div>
        );
      })}
      <div className="row" style={{ gap: 8 }}>
        <button
          className="btn btn-ghost"
          style={{ height: 26 }}
          disabled={tiers.length >= MAX_TIERS}
          onClick={() => onChange(addTier(tiers))}
        >
          + 加一档（{tiers.length}/{MAX_TIERS}）
        </button>
        <span className="dim" style={{ fontSize: 11.5 }}>
          按总 token（输入 + 输出）选档：第一个 token 上限 ≥ 实际用量的档生效
        </span>
      </div>
    </div>
  );
}
