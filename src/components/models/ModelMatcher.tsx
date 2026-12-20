// "按名称测试匹配"（对齐 Langfuse 的 TestModelMatch）：输入一个真实模型名，
// 看它命中了哪条定义、按什么规则命中、单价与分档是什么。
// 匹配由后端 /api/v1/prices?match= 回答 —— 同一套最长前缀逻辑，不在这里再写一份。
import { useState } from 'react';
import { errText } from '../../hooks';
import { modelApi, type MatchKind, type ModelMatch } from './modelApi';

const KIND_LABEL: Record<MatchKind, string> = {
  exact: '精确命中',
  prefix: '前缀命中',
  default: '回落到 default',
  none: '没有命中（按 0 计费）',
};

const fmtPrice = (v: number | undefined) => (v === undefined ? '—' : `$${v}`);

export function ModelMatcher() {
  const [name, setName] = useState('');
  const [result, setResult] = useState<ModelMatch | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async () => {
    const q = name.trim();
    if (!q) {
      setResult(null);
      setErr('');
      return;
    }
    setBusy(true);
    setErr('');
    try {
      const res = await modelApi.match(q);
      setResult(res.match ?? null);
    } catch (e) {
      setErr(errText(e));
      setResult(null);
    } finally {
      setBusy(false);
    }
  };

  const def = result?.definition;
  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="row" style={{ gap: 8 }}>
        <input
          className="input mono"
          data-testid="models-matcher"
          value={name}
          placeholder="如 gpt-4o-2024-08-06"
          aria-label="按名称测试匹配"
          onChange={e => setName(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') void run(); }}
        />
        <button className="btn" onClick={() => void run()} disabled={busy}>{busy ? '匹配中…' : '测试匹配'}</button>
      </div>
      <div data-testid="models-matcher-result" className="dim" style={{ fontSize: 12, lineHeight: 1.9 }}>
        {err ? <span style={{ color: 'var(--bad)' }}>匹配失败：{err}</span>
          : !result ? '输入实际调用的模型名称，这里会显示命中的规则与单价。'
            : result.kind === 'none' || !def ? (
              <span>
                <b className="mono">{result.model}</b> → 没有命中任何定义：这条调用不会计入成本（既没有同名/前缀定义，也没有 default 条目）。
              </span>
            ) : (
              <div className="stack" style={{ gap: 2 }}>
                <div>
                  <b className="mono">{result.model}</b> → <b className="mono">{result.resolved}</b>
                  <span style={{ marginLeft: 6 }}>（{KIND_LABEL[result.kind]}）</span>
                </div>
                <div>
                  单位 {def.unit && def.unit !== 'per_1m_tokens' ? def.unit : '每百万 Token'} · 输入 {fmtPrice(def.input)}/1M · 输出 {fmtPrice(def.output)}/1M
                  {' · '}缓存读取 {def.cache_read ? `${fmtPrice(def.cache_read)}/1M` : '未设'}
                  {' · '}分档 {(def.tiers ?? []).length}
                </div>
                {(def.tiers ?? []).length > 0 && (
                  <div>
                    {(def.tiers ?? []).map((t, i) => (
                      <span key={i} style={{ marginRight: 10 }}>
                        第 {i + 1} 档 {t.up_to_tokens === null ? '不限' : `≤ ${t.up_to_tokens}`}：{fmtPrice(t.input)} / {fmtPrice(t.output)}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
      </div>
    </div>
  );
}
