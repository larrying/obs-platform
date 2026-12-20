// Playground 的「多模型对比（C3）」与「保存配置（C4）」接口。
// 这两条路径还没进 agentApi.ts，所以页面直接 fetch：错误一律解析后端
// {"error":"中文原因"} 并抛成 `状态码 + 原因`，页面 errText() 抹掉状态码后原样显示，
// 不要只 toast 一句“失败”。
import { currentNamespace } from '../../data/agentApi';

/** 一次调用的模型参数：对比的一列 = 预设里存的一行 */
export interface PlaygroundRunIn { model?: string; temperature?: number; max_tokens?: number }

/** 对比的一列结果：ok=false 时 error 是后端的中文原因，其余指标为零值 */
export interface PlaygroundCompareItem {
  model: string; ok: boolean;
  output?: string; error?: string;
  latency_ms?: number;
  usage?: { input_tokens?: number; output_tokens?: number };
  cost_usd?: number; warnings?: string[];
}

export interface PlaygroundPresetRun { model: string; temperature?: number; max_tokens?: number }

export interface PlaygroundPreset {
  id: string; name: string;
  prompt?: string; vars?: Record<string, string>;
  runs: PlaygroundPresetRun[]; created_ms?: number;
}

/** POST /playground/presets 的入参：不带 id = 新建，带 id = 更新 */
export interface PlaygroundPresetInput {
  id?: string; name: string;
  prompt?: string; vars?: Record<string, string>; runs: PlaygroundRunIn[];
}

const BASE = '/api/v1';

// namespace 跟随全局选择
function withScope(path: string): string {
  const qs = new URLSearchParams();
  const sys = currentNamespace();
  if (sys) qs.set('namespace', sys);
  const q = qs.toString();
  return `${BASE}${path}${q ? `?${q}` : ''}`;
}

async function reasonOf(res: Response): Promise<string> {
  const text = (await res.text()).trim();
  let reason = text;
  try {
    const j = JSON.parse(text) as { error?: string };
    if (j.error) reason = j.error;
  } catch { /* 非 JSON（代理返回的 HTML 等）：原样带回 */ }
  return `${res.status} ${reason.slice(0, 300) || res.statusText}`;
}

export async function compareModels(x: {
  prompt: string; vars: Record<string, string>; runs: PlaygroundRunIn[];
  messages?: { role: 'system' | 'user' | 'assistant'; content: string }[];
  tools?: unknown[];
  response_schema?: Record<string, unknown>;
}): Promise<PlaygroundCompareItem[]> {
  const res = await fetch(withScope('/playground/compare'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(x), cache: 'no-store',
  });
  if (!res.ok) throw new Error(await reasonOf(res));
  const j = await res.json() as { results?: PlaygroundCompareItem[] };
  return j.results ?? [];
}

export async function loadPlaygroundPresets(): Promise<PlaygroundPreset[]> {
  const res = await fetch(withScope('/playground/presets'), {
    headers: { Accept: 'application/json' }, cache: 'no-store',
  });
  if (!res.ok) throw new Error(await reasonOf(res));
  const j = await res.json() as { presets?: PlaygroundPreset[] };
  return j.presets ?? [];
}

export async function savePlaygroundPreset(x: PlaygroundPresetInput): Promise<PlaygroundPreset[]> {
  const res = await fetch(withScope('/playground/presets'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(x), cache: 'no-store',
  });
  if (!res.ok) throw new Error(await reasonOf(res));
  const j = await res.json() as { presets?: PlaygroundPreset[] };
  return j.presets ?? [];
}
