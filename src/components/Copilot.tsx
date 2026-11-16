// AI 助手（Copilot）：右上入口 → 侧边面板，SSE 流式；未配置模型时给出配置引导。
import { useEffect, useRef, useState } from 'react';

interface Msg { role: 'user' | 'assistant'; text: string }

export default function Copilot() {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<{ enabled: boolean; model?: string; base_url?: string } | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [steps, setSteps] = useState<{ index: number; tool?: string; duration_ms?: number; summary?: string; error?: string }[]>([]);
  const [refs, setRefs] = useState<string[]>([]);
  const [followups, setFollowups] = useState<string[]>([]);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<{ prompt?: string }>).detail;
      setOpen(true);
      if (detail?.prompt) setInput(detail.prompt);
    };
    window.addEventListener('copilot:open', onOpen);
    return () => window.removeEventListener('copilot:open', onOpen);
  }, []);

  useEffect(() => {
    fetch('/api/v1/ai/status').then(r => r.json()).then(setStatus).catch(() => setStatus({ enabled: false }));
  }, []);
  useEffect(() => { boxRef.current?.scrollTo({ top: 1e9 }); }, [msgs]);

  const send = async () => {
    const q = input.trim();
    if (!q || busy) return;
    setInput(''); setBusy(true); setSteps([]);
    setMsgs(m => [...m, { role: 'user', text: q }, { role: 'assistant', text: '' }]);
    const payload = {
      q,
      route: location.hash.replace(/^#\/?/, '') || 'overview',
      from_ms: 0, to_ms: Date.now(),
      history: msgs.filter(m => m.text).slice(-6).map(m => ({ role: m.role, content: m.text })),
    };
    const es = new EventSource('/api/v1/ai/chat?payload=' + encodeURIComponent(JSON.stringify(payload)));
    const append = (piece: string) => setMsgs(m => {
      const copy = m.slice();
      copy[copy.length - 1] = { ...copy[copy.length - 1], text: copy[copy.length - 1].text + piece };
      return copy;
    });
    es.addEventListener('step_start', (ev) => {
      const st = JSON.parse((ev as MessageEvent).data);
      setSteps(x => [...x, st]);
    });
    es.addEventListener('step_end', (ev) => {
      const st = JSON.parse((ev as MessageEvent).data);
      setSteps(x => x.map(s => (s.index === st.index ? { ...s, ...st } : s)));
    });
    es.addEventListener('answer', (ev) => {
      const d = JSON.parse((ev as MessageEvent).data);
      const a = d.answer ?? {};
      setMsgs(m => {
        const copy = m.slice();
        copy[copy.length - 1] = { role: 'assistant', text: a.answer ?? '(空回答)' };
        return copy;
      });
      setRefs(a.refs ?? []);
      setFollowups(a.followups ?? []);
      setBusy(false);
      es.close();
    });
    es.addEventListener('error', (ev) => {
      let msg = '回答失败';
      try { msg = JSON.parse((ev as MessageEvent).data).message || msg; } catch { /* transport error */ }
      append(`\n[${msg}]`);
      setBusy(false);
      es.close();
    });
    es.onerror = () => {
      setBusy(false);
      es.close();
    };
  };

  return (
    <>
      <button className="btn" onClick={() => setOpen(o => !o)} title="AI 助手">AI 助手</button>
      {open && (
        <aside className="copilot">
          <header className="copilot-head">
            <div className="row" style={{ gap: 8 }}>
              <b style={{ fontSize: 13 }}>AI 助手</b>
              {status && <span className="pill plain">{status.enabled ? (status.model || '已启用') : '未配置'}</span>}
            </div>
            <button className="btn btn-ghost" onClick={() => setOpen(false)}>✕</button>
          </header>
          {!status?.enabled ? (
            <div className="copilot-body">
              <div className="empty" style={{ padding: 20 }}>
                <div className="e-main">还没有接入模型</div>
                <div className="e-why">在配置文件的 ai 段填入任意 OpenAI 兼容端点即可启用。</div>
                <div className="mono" style={{ fontSize: 11, color: 'var(--t3)', textAlign: 'left', background: 'var(--surface-2)', padding: 10, borderRadius: 4 }}>
                  {'ai:\n  enabled: true\n  base_url: http://llm-gateway:8000/v1\n  model: qwen2.5-72b-instruct\n  data_policy: L2'}
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="copilot-body" ref={boxRef}>
                {msgs.length === 0 && <div className="dim" style={{ fontSize: 12, padding: 12 }}>可以问：这个错误率为什么升高？最慢的三个工具是哪些？成本主要花在哪个模型？</div>}
                {msgs.map((m, i) => (
                  <div key={i} className={'msg ' + m.role}>
                    <div className="msg-role">{m.role === 'user' ? '我' : 'AI'}</div>
                    <div className="msg-text">{m.text || (busy && i === msgs.length - 1 ? '…' : '')}</div>
                    {m.role === 'assistant' && i === msgs.length - 1 && steps.length > 0 && (
                      <div className="cp-steps">
                        {steps.map(st => (
                          <div key={st.index} className={'cp-step' + (st.error ? ' err' : '')}>
                            <span className="cp-step-n">{st.index}</span>
                            <span className="cp-step-tool mono">{st.tool}</span>
                            {st.summary && <span className="cp-step-sum">{st.summary}</span>}
                            {st.duration_ms != null && <span className="cp-step-ms">{Math.round(Number(st.duration_ms))}ms</span>}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
                {refs.length > 0 && (
                  <div className="cp-refs">
                    <div className="dim" style={{ fontSize: 11, marginBottom: 4 }}>引用</div>
                    {refs.map((r, i) => <div key={i} className="cp-ref mono">{r}</div>)}
                  </div>
                )}
                {followups.length > 0 && (
                  <div className="cp-sugs">
                    {followups.map(f => (
                      <button key={f} className="btn btn-ghost" style={{ fontSize: 11, height: 24 }} onClick={() => setInput(f)}>{f}</button>
                    ))}
                  </div>
                )}
              </div>
              <div className="copilot-foot">
                <input className="input" value={input} onChange={e => setInput(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') send(); }} placeholder="问点什么…（Enter 发送）" />
                <button className="btn btn-primary" disabled={busy || !input.trim()} onClick={send}>发送</button>
              </div>
            </>
          )}
        </aside>
      )}
    </>
  );
}
