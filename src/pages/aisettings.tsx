// 平台 › AI 模型设置：Copilot / 自动评估 / 话题归类共用这一份模型配置。
// 「保存」只写配置，「测试连通性」才真的打一次模型接口 —— 两个动作必须分开：
// 保存成功不代表模型可用（端点写得对、密钥已过期的情况很常见）。
import { useEffect, useState } from 'react';
import { agentApi, apiMissing, type AAiConfig, type AAiTest } from '../data/agentApi';
import { errText } from '../hooks';
import { Card, Empty, ErrorState, Field, Input, PageWrap, Pill, SkeletonRows, TitleRow, toast } from '../ui';

export default function AISettings() {
  const [cfg, setCfg] = useState<AAiConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [missing, setMissing] = useState(false);
  const [tick, setTick] = useState(0);
  // 表单草稿：自动刷新/切页面不覆盖正在输入的框，只有保存或撤销才回到服务端值
  const [enabled, setEnabled] = useState(false);
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [fieldErr, setFieldErr] = useState<{ baseUrl?: string; model?: string; apiKey?: string }>({});
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<AAiTest | null>(null);

  const apply = (c: AAiConfig) => {
    setCfg(c);
    setEnabled(!!c.enabled);
    setBaseUrl(c.base_url ?? '');
    setModel(c.model ?? '');
    setApiKey('');
    setFieldErr({});
  };

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr(''); setMissing(false);
    agentApi.aiConfig()
      .then(c => { if (alive) apply(c); })
      .catch(e => {
        if (!alive) return;
        if (apiMissing(e)) setMissing(true); else setErr(errText(e));
      })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [tick]);

  // 已配置 = 端点、模型与密钥都在（后端启用 AI 的硬条件，也是“能不能真的调通”的条件）
  const configured = !!(cfg?.api_key_set && (cfg.base_url ?? '').trim() && (cfg.model ?? '').trim());
  const dirty = !!cfg && (enabled !== cfg.enabled || baseUrl !== cfg.base_url || model !== cfg.model || apiKey !== '');

  const save = async () => {
    const url = baseUrl.trim(), m = model.trim();
    const fe: { baseUrl?: string; model?: string; apiKey?: string } = {};
    if (!url) fe.baseUrl = '不能为空，例：https://api.openai.com/v1';
    else if (!/^https?:\/\//i.test(url)) fe.baseUrl = '必须以 http:// 或 https:// 开头';
    if (!m) fe.model = '不能为空，例：gpt-4o-mini';
    // 后端的硬规则：启用 AI 必须有 base_url + model + api_key，提前拦住比等 400 好
    if (enabled && !cfg?.api_key_set && !apiKey.trim()) fe.apiKey = '启用前必须填写密钥';
    setFieldErr(fe);
    if (fe.baseUrl || fe.model || fe.apiKey) return;
    setSaving(true);
    try {
      // 空 api_key 不下发：后端据此保留已存的密钥（接口只回 api_key_set，不回明文）
      await agentApi.saveAiConfig({ enabled, base_url: url, model: m, ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}) });
      // 回包形状不可靠，保存后一律重读一次：以服务端存下的值回填表单（并清空密钥框）
      setTick(t => t + 1);
      setTest(null); // 配置变了，上次的连通性结论不再可信
      toast('已保存');
    } catch (e) {
      toast('保存失败：' + errText(e));
    } finally {
      setSaving(false);
    }
  };

  const runTest = async () => {
    setTesting(true); setTest(null);
    try {
      setTest(await agentApi.testAi());
    } catch (e) {
      // 接口本身失败（含未就绪）也是一种“不通”，但要保留原因
      setTest({ ok: false, latency_ms: 0, error: errText(e) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <PageWrap>
      <TitleRow title="AI 模型设置" actions={
        <span className="pillrow">
          <Pill state={configured ? 'ok' : 'plain'}>{configured ? '已配置' : '未配置'}</Pill>
          {test && <Pill state={test.ok ? 'ok' : 'bad'}>{test.ok ? '连通' : '不通'}</Pill>}
        </span>
      } />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {err ? (
          <Card title="AI 模型设置"><ErrorState msg={err} onRetry={() => setTick(t => t + 1)} /></Card>
        ) : missing ? (
          <Card title="AI 模型设置">
            <Empty main="后端还没有这个接口" why="当前版本未提供 /api/v1/ai/config（404/405）。接口就绪后点重试即可，页面不会显示假配置。"
              action={<button className="btn" onClick={() => setTick(t => t + 1)}>重试</button>} />
          </Card>
        ) : loading || !cfg ? <SkeletonRows n={4} /> : (
          <div className="settings-col">
            <Card title="模型配置" sub="Copilot / 自动评估 / 话题归类共用同一份配置"
              right={dirty ? <span className="dim" style={{ fontSize: 12 }}>有未保存的修改</span> : undefined}>
              <Field label="启用 AI 能力" hint="停用后 Copilot 入口隐藏，自动评估不再调用模型">
                <label className="row" style={{ gap: 8, fontSize: 13 }}>
                  <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
                  <span>{enabled ? '已启用' : '已停用'}</span>
                </label>
              </Field>
              <Field label="base_url" hint="OpenAI 兼容端点，通常带 /v1" error={fieldErr.baseUrl}>
                <Input value={baseUrl} onChange={setBaseUrl} placeholder="https://api.openai.com/v1" mono />
              </Field>
              <Field label="model" hint="对话与评估用的模型名" error={fieldErr.model}>
                <Input value={model} onChange={setModel} placeholder="gpt-4o-mini" mono />
              </Field>
              <Field label="api_key" hint={cfg.api_key_set ? '已配置，留空则保持不变' : '尚未配置，填入后保存'} error={fieldErr.apiKey}>
                <input className="input mono" type="password" autoComplete="off" spellCheck={false}
                  value={apiKey}
                  placeholder={cfg.api_key_set ? '••••••••（留空保持不变）' : 'sk-…'}
                  onChange={e => setApiKey(e.target.value)} />
              </Field>
              <div className="row" style={{ gap: 8, marginTop: 4 }}>
                <button className="btn btn-primary" onClick={save} disabled={saving}>{saving ? '保存中…' : '保存'}</button>
                <button className="btn" onClick={runTest} disabled={testing}>{testing ? '测试中…' : '测试连通性'}</button>
                <span className="spacer" />
                <button className="btn btn-ghost" onClick={() => { apply(cfg); setTest(null); }} disabled={!dirty}>撤销修改</button>
              </div>
              {(testing || test) && <TestResult r={test} pending={testing} />}
            </Card>

            <Card title="这份配置怎么起作用">
              <ul className="notelist">
                <li>是<b>平台级</b>配置：不随顶栏「命名空间」变化；切换「环境」时改的是该环境自己那一份。</li>
                <li><b>api_key 只写不读</b>：保存后接口只回「是否已配置」，页面上不会再显示明文。</li>
                <li>「测试连通性」用的是<b>已保存的</b>配置：改了字段先保存再测，否则测的还是旧值。</li>
                <li>部署时也可以用环境变量注入（<code className="mono">OBS_AI_BASE_URL</code> / <code className="mono">OBS_AI_MODEL</code> / <code className="mono">OBS_AI_KEY</code>）。</li>
              </ul>
            </Card>
          </div>
        )}
      </div>
    </PageWrap>
  );
}

function TestResult({ r, pending }: { r: AAiTest | null; pending: boolean }) {
  if (pending) return <div className="testbox"><span className="dim">正在向模型发一次请求…</span></div>;
  if (!r) return null;
  return (
    <div className={'testbox ' + (r.ok ? 'ok' : 'bad')}>
      <span style={{ fontWeight: 700, color: r.ok ? 'var(--ok)' : 'var(--bad)' }}>{r.ok ? '✓' : '✗'}</span>
      <div style={{ minWidth: 0 }}>
        <div>
          {r.ok ? '连通正常' : '连接失败'}
          {typeof r.latency_ms === 'number' && r.latency_ms > 0 ? ` · 耗时 ${Math.round(r.latency_ms)}ms` : ''}
          {r.ok && r.model ? ` · ${r.model}` : ''}
        </div>
        {r.ok && r.reply && <div className="mono dim" style={{ fontSize: 11.5, marginTop: 2 }}>回复：{r.reply}</div>}
        {r.error && <div className="mono dim" style={{ fontSize: 11.5, marginTop: 2, wordBreak: 'break-all' }}>{r.error}</div>}
      </div>
    </div>
  );
}
