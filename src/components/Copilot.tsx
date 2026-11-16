// AI 助手（Copilot）：右上入口 → 侧边面板，SSE 流式；未配置模型时给出配置引导。
import { useEffect, useRef, useState } from 'react';

interface Msg { role: 'user' | 'assistant'; text: string }

export default function Copilot() {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<{ enabled: boolean; model?: string; base_url?: string } | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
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
    setInput(''); setBusy(true);
    setMsgs(m => [...m, { role: 'user', text: q }, { role: 'assistant', text: '' }]);
    try {
      const res = await fetch(`/api/v1/ai/chat?q=${encodeURIComponent(q)}`, { headers: { Accept: 'text/event-stream' } });
      if (!res.ok || !res.body) {
        const body = await res.text().catch(() => '');
        setMsgs(m => [...m.slice(0, -1), { role: 'assistant', text: `请求失败：${res.status} ${body.slice(0, 140)}` }]);
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          const t = line.replace(/^data:\s?/, '').trim();
          if (!t || t === '[DONE]') continue;
          let piece = t;
          try {
            const j = JSON.parse(t);
            piece = j.delta ?? j.content ?? j.text ?? j.message ?? '';
            if (j.tool) piece = `\n· 调用工具 ${j.tool}\n`;
          } catch { /* plain text chunk */ }
          if (piece) setMsgs(m => {
            const copy = m.slice();
            copy[copy.length - 1] = { ...copy[copy.length - 1], text: copy[copy.length - 1].text + piece };
            return copy;
          });
        }
      }
    } finally { setBusy(false); }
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
                  </div>
                ))}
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
