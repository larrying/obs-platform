// 测试 tab：粘贴一条 span 的属性，用当前草稿（未保存也算）跑一次映射，
// 右边看归一化结果与每条值的来源；没被任何规则认领的属性标红 —— 这才是
// "我配的规则到底吃到了什么"可直接回答的形态。
import { useState } from 'react';
import { attrMappingApi, isRecord, messageOf } from './api';
import type { MappingGroup, MappingTestResult } from './types';
import { targetLabel } from './types';

interface Props {
  groups: MappingGroup[];
  onError: (msg: string) => void;
  onClearError: () => void;
}

// 预置一份「典型混乱现场」：同一个模型在两个方言里各有一个键，
// 正好演示"组顺序决定谁赢"。
const SAMPLE = JSON.stringify({
  'llm.model': 'GPT-4o',
  'gen_ai.request.model': 'gpt-4o',
  'gen_ai.system': 'openai',
  'gen_ai.usage.prompt_tokens': 1280,
  'gen_ai.usage.completion_tokens': 320,
  'session.id': 'sess-42',
  'user.id': 'u_1024',
  'service.name': 'checkout',
}, null, 2);

/**
 * 解析输入：既接受平铺的属性表（{ "llm.model": "..." }），也接受整条 span
 * （{ "attributes": {...}, "resource": {...} }）—— 用户从链路详情复制的通常是后者，
 * 多剥一层省得他们手工删。
 */
function parseAttributes(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error('需要一段 JSON 对象：{ "属性名": 值, ... }');
  return isRecord(parsed.attributes) ? parsed.attributes : parsed;
}

const valueText = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

export function TestPanel({ groups, onError, onClearError }: Props) {
  const [input, setInput] = useState(SAMPLE);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<MappingTestResult | null>(null);
  // 跑过的那一份属性：结果与输入必须对应，所以不直接用当前 textarea 的内容
  const [tested, setTested] = useState<Record<string, unknown> | null>(null);

  const run = async () => {
    onClearError();
    let attributes: Record<string, unknown>;
    try {
      attributes = parseAttributes(input);
    } catch (e) {
      onError('输入的 JSON 解析失败：' + messageOf(e));
      return;
    }
    setRunning(true);
    try {
      setResult(await attrMappingApi.test(attributes, groups));
      setTested(attributes);
    } catch (e) {
      onError('试映射失败：' + messageOf(e));
    } finally {
      setRunning(false);
    }
  };

  const matched = new Set((result?.hits ?? []).map(h => h.source));
  const unmatched = tested ? Object.keys(tested).filter(k => !matched.has(k)) : [];
  const mappedKeys = result ? Object.keys(result.mapped) : [];

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(320px, 1fr) minmax(360px, 1fr)', gap: 12, alignItems: 'start' }}>
      <section className="card">
        <header className="card-head">
          <div className="card-title">样本属性</div>
          <div className="card-sub">span 的属性 JSON（也可以直接粘整条 span）</div>
          <span className="spacer" />
          <button className="btn btn-primary" data-testid="am-test-run" onClick={run} disabled={running}>
            {running ? '映射中…' : '试映射'}
          </button>
        </header>
        <div className="card-body">
          <textarea
            className="input mono"
            data-testid="am-test-input"
            style={{ minHeight: 260, lineHeight: 1.6, fontSize: 12 }}
            spellCheck={false}
            value={input}
            onChange={e => setInput(e.target.value)}
          />
          <div className="dim" style={{ fontSize: 11.5, marginTop: 6 }}>
            用当前页面上的规则（含还没保存的改动）跑一次，不会写入任何东西。
          </div>
        </div>
      </section>

      <section data-testid="am-test-result" className="card">
        <header className="card-head">
          <div className="card-title">映射结果</div>
          <div className="card-sub">归一化后的字段 · 每条值取自哪个属性</div>
        </header>
        <div className="card-body">
          {!result ? (
            <div className="dim" style={{ fontSize: 12, padding: '12px 2px', lineHeight: 1.7 }}>
              还没有结果。左边粘一份属性，点「试映射」看哪些字段会被填上、哪些属性没人认领。
            </div>
          ) : (
            <>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--t2)', marginBottom: 6 }}>
                归一化字段 {mappedKeys.length} 个
              </div>
              {mappedKeys.length === 0 ? (
                <div className="dim" style={{ fontSize: 12, marginBottom: 10, lineHeight: 1.7 }}>
                  没有任何字段被映射：检查来源属性名是否写对（大小写、点号都要一致），以及这一步的组是否启用。
                </div>
              ) : (
                <table className="tbl dense" style={{ marginBottom: 10 }}>
                  <tbody>
                    {mappedKeys.map(k => (
                      <tr key={k}>
                        <td style={{ width: '34%', color: 'var(--t2)' }}>{targetLabel(k)} <span className="dim mono" style={{ fontSize: 11 }}>{k}</span></td>
                        <td className="mono">{result.mapped[k]}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--t2)', marginBottom: 4 }}>
                命中来源 {result.hits.length} 条
              </div>
              {result.hits.length === 0 ? (
                <div className="dim" style={{ fontSize: 12, marginBottom: 10 }}>没有规则命中。</div>
              ) : (
                <div style={{ marginBottom: 10 }}>
                  {result.hits.map((h, i) => (
                    <div
                      key={`${h.target}-${i}`}
                      data-testid="am-test-hit"
                      className="row"
                      style={{ gap: 8, padding: '4px 0', borderBottom: '1px solid var(--line)', fontSize: 12 }}>
                      <span className="mono">{h.source}</span>
                      <span className="dim">→</span>
                      <span>{targetLabel(h.target)}</span>
                      <span className="mono" style={{ color: 'var(--primary)' }}>{h.value}</span>
                      <span className="spacer" />
                      <span className="dim" style={{ fontSize: 11 }}>来自「{h.rule_group}」</span>
                    </div>
                  ))}
                </div>
              )}

              {tested && (
                <>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--t2)', marginBottom: 4 }}>
                    输入属性 {Object.keys(tested).length} 个 · 未命中 {unmatched.length} 个
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                    {Object.keys(tested).map(k => {
                      const hit = matched.has(k);
                      return (
                        <span
                          key={k}
                          className="mono"
                          title={valueText(tested[k])}
                          style={{
                            fontSize: 11.5, padding: '1px 6px', borderRadius: 4,
                            border: '1px solid ' + (hit ? 'var(--line-2)' : 'var(--bad)'),
                            color: hit ? 'var(--t2)' : 'var(--bad-text)',
                            background: hit ? 'var(--surface-2)' : 'var(--bad-bg)',
                          }}>
                          {k}{hit ? '' : ' · 未命中'}
                        </span>
                      );
                    })}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </section>
    </div>
  );
}
