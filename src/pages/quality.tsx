import { useUrlState, useHashTab } from '../hooks';
import { useEffect, useState, type CSSProperties } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AskAI } from '../components/AskAI';
import { DatasetCsvButtons } from '../components/datasets/DatasetCsvButtons';
import { ExperimentCompareBoard } from '../components/experiments/ExperimentCompareBoard';
import { FolderLayout, FolderPane } from '../components/folders/FolderPane';
import { folderOptions, folderParam, matchFolder, parseFolderParam, type FolderSel } from '../components/folders/folders';
import { useFolders } from '../components/folders/useFolders';
import { LabelChip } from '../components/prompts/LabelChip';
import { LabelEvidence } from '../components/prompts/LabelEvidence';
import { experimentStatusText, experimentStatusTone } from '../lib/experiments';
import { LabelFilterBar } from '../components/prompts/LabelFilter';
import { LabelMenu } from '../components/prompts/LabelMenu';
import { PromptDepsBadge, PromptDepsDrawer } from '../components/prompts/PromptDeps';
import { countByLabel, matchLabelFilter, sortVersionsDesc, type LabelFilter } from '../components/prompts/labels';
import { agentApi, type AEvaluator, type AExperiment, type ADatasetItem, type APrompt, type APromptVersion, type APromptVersionRelease, type APromptSaveBody, type AScore, type AScoreCategory, type AScoreScale } from '../data/agentApi';
import { EvalTemplatesPanel } from '../components/evals/EvalTemplatesPanel';
import { evalTemplateApi, promptProtectedApi, type EvalTemplate } from '../data/aiExtrasApi';
import { copyText } from '../lib/clipboard';
import type { MetricPoint } from '../types';
import { Chart, ErrorState, usd, winMs, NextSteps, winToRange } from '../ui';
import { Card, Drawer, Empty, Field, Input, Kpi, Modal, PageWrap, Pill, Select, SkeletonRows, Table, TabRow, TitleRow, nf, pct, toast, ts } from '../ui';
import { decodeDisplayText } from '../lib/displayText';
import { Settings2 } from 'lucide-react';
import { isScorePassed, scoreLabelText } from '../lib/scores';

// ---------- 评估器评分类型（A1）：数值区间 / 分类 / 布尔 / 文本 ----------
// 接口字段为 evaluator.scale；后端先于前端上线，未下发时按老行为（0–1 数值）兜底。
// 分类档位带显式分值（0..1）；旧数据的纯字符串数组由后端按旧顺序折算成 1…0。
type ScaleKind = AScoreScale['kind'];
type EvalScale = AScoreScale;
// 作业配置：GET /evaluations 的每个评估器带回 options（后端已存；time_scope 目前只存不用）
type JobOptions = { template_id?: string; filter?: string; sampling?: number; delay_ms?: number; time_scope?: string; score_name?: string };
type XEvaluator = AEvaluator & { scale?: EvalScale; archived?: boolean; options?: JobOptions };

const SCALE_KINDS: [ScaleKind, string][] = [
  ['numeric', '数值'], ['categorical', '分类'], ['boolean', '布尔'], ['text', '文本'],
];

// Prompt 版本 tab 的 label 筛选写进 URL（?label=production）：刷新不丢、复制链接能还原。
// 提成模块常量是因为 useUrlState 的 setter 依赖 defaults 的身份，行内字面量每次渲染都换。
const PROMPT_LABEL_URL = { label: '' };
// 文件夹筛选同理写进 URL（?folder=prompts:fd_1）：值里带 kind，两棵树共用一个参数。
const FOLDER_URL = { folder: '' };

// Prompt 版本表的行尾动作区。共享的 .row-actions 是 nowrap 的 flex（全站样式，这里不改它）：
// 这一格要横排「依赖徽标 + 归属下拉 + 设为生产版本 + label」四个控件，按字号/内边距推算合计
// 约 295–325px，动作列窄于它就互相压住，超出的部分还会被 td 的 overflow:hidden 裁掉（看不见也点不到）。
// 所以在这一层内部再套一个可换行的 flex：
// - flex:1 1 auto：撑满动作列，只在放不下时收缩；不写它，容器会跟着内容一起变宽，永不换行；
// - minWidth:0：flex 项默认 min-width:auto（按内容定宽），允许收缩到内容宽度以下才会触发换行；
// - 子项保持 .btn 的 nowrap（「设为生产版本」不会被压成两行），放不下就整块掉到下一行、右对齐；
// - 归属下拉另加 maxWidth:100%：文件夹名是用户起的，名字很长时下拉会按最宽的 option 撑开
//   把同一行的按钮顶出列外。
// 选纯 flex-wrap，而不是「量列宽、窄于 340px 时让归属下拉独占一行」：后者要 ResizeObserver +
// 逐行重渲染，而换行点只由动作列宽度决定（1440 下动作列约 325px，横向 295px 的控件仍是一行，
// 更窄才换行），不需要 JS 参与。
const ROW_ACTIONS_STYLE: CSSProperties = {
  display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end',
  gap: 3, flex: '1 1 auto', minWidth: 0, maxWidth: '100%',
};

/** 分类档位输入框的语法：`好=1, 一般=0.6, 差=0`；只写名字则按顺序补分值（首 1 末 0） */
const splitCats = (s: string): AScoreCategory[] => {
  const parts = s.split(',').map(x => x.trim()).filter(Boolean);
  return parts.map((p, i) => {
    const [label, rawValue] = p.split(/[=:]/).map(x => x.trim());
    const v = rawValue === undefined || rawValue === '' ? NaN : Number(rawValue);
    const fallback = parts.length <= 1 ? 1 : 1 - i / (parts.length - 1);
    return { label, value: isFinite(v) ? v : fallback };
  });
};
const catsToText = (cats?: AScoreCategory[]) => (cats ?? []).map(c => `${c.label}=${c.value}`).join(', ');

// 接口报错是「状态码 + 原始响应体」：这里抠出中文 error 文案，
// 尤其是 503「模型未配置」那类可照着做的提示不能让用户看 JSON。
const errText = (e: unknown) => {
  const s = String((e as Error)?.message ?? e);
  const m = s.match(/"error"\s*:\s*"([^"]*)"/);
  return (m ? m[1] : s.replace(/^\d{3}\s*/, '')).trim();
};

function normScale(s?: EvalScale): EvalScale {
  const shared = { ...(s?.description ? { description: s.description } : {}), ...(s?.archived ? { archived: true } : {}) };
  if (s?.kind === 'categorical') return { kind: 'categorical', categories: s.categories ?? [], ...shared };
  if (s?.kind === 'boolean' || s?.kind === 'text') return { kind: s.kind, ...shared };
  return { kind: 'numeric', min: s?.min ?? 0, max: s?.max ?? 1, ...shared };
}

// 阈值 / 开关 / 评分类型 / 作业配置都走同一个接口；每次带全 name+enabled+threshold，
// 避免后端把已存的配置重置成零值（可选字段用指针：不传 = 保留，传空串 = 清除）。
async function saveEvaluatorConfig(body: {
  name: string; enabled: boolean; threshold: number; scale?: EvalScale;
  sampling?: number; delay_ms?: number; filter?: string; template_id?: string;
}): Promise<AEvaluator[]> {
  const res = await fetch('/api/v1/evaluator-configs', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error((await res.text()).trim().slice(0, 200) || `HTTP ${res.status}`);
  const j = await res.json() as { evaluators?: AEvaluator[] };
  if (!Array.isArray(j.evaluators)) throw new Error('响应里没有 evaluators');
  return j.evaluators;
}

/** 评分类型单元格：改 kind 后按需补分类/数值区间/文本说明，点保存才提交 */
function ScaleEditor({ ev, onSaved }: { ev: XEvaluator; onSaved: (list: AEvaluator[]) => void }) {
  const [base, setBase] = useState<EvalScale>(() => normScale(ev.scale));
  const [kind, setKind] = useState<ScaleKind>(base.kind);
  const [cats, setCats] = useState(catsToText(base.categories));
  const [min, setMin] = useState(String(base.min ?? 0));
  const [max, setMax] = useState(String(base.max ?? 1));
  const [desc, setDesc] = useState(base.description ?? '');
  const [busy, setBusy] = useState(false);
  const minN = Number(min), maxN = Number(max);
  const archived = base.archived === true;
  const shared = { ...(desc.trim() ? { description: desc.trim() } : {}), ...(archived ? { archived: true } : {}) };
  const draft: EvalScale = kind === 'numeric'
    ? { kind, min: minN, max: maxN, ...shared }
    : kind === 'categorical' ? { kind, categories: splitCats(cats), ...shared }
    : { kind, ...shared };
  const dirty = JSON.stringify(draft) !== JSON.stringify(base);

  const save = async (patch?: Partial<EvalScale>) => {
    const target: EvalScale = { ...draft, ...patch };
    if (target.kind === 'numeric' && !(isFinite(minN) && isFinite(maxN) && maxN > minN)) { toast('数值区间需要 min < max'); return; }
    if (target.kind === 'categorical' && (target.categories ?? []).length === 0) { toast('分类至少填一个档位'); return; }
    if (target.kind === 'categorical' && (target.categories ?? []).some(c => !(c.value >= 0 && c.value <= 1))) { toast('分类分值必须在 0~1 之间'); return; }
    setBusy(true);
    try {
      const list = await saveEvaluatorConfig({ name: ev.name, enabled: ev.enabled, threshold: ev.threshold, scale: target });
      onSaved(list);
      setBase(target);
      // 后端没回显 scale = 还没实现，别让用户以为已经生效
      const echoed = list.find(x => x.name === ev.name) as XEvaluator | undefined;
      toast(echoed?.scale ? '已保存评分类型' : '已提交评分类型，稍后刷新生效');
    } catch (e) {
      // 改 kind 会被后端拒（409 创建后不可改）：选择器退回真实值，否则 UI 会一直显示未生效的类型
      const msg = String((e as Error).message ?? e);
      if (/409|不可修改/.test(msg)) { setKind(base.kind); toast('评分类型创建后不可改：' + msg.replace(/^409\s*/, '')); }
      else toast('保存失败：' + msg);
    } finally { setBusy(false); }
  };

  return (
    <span className="row flex-wrap" style={{ gap: 4, opacity: archived ? 0.55 : 1 }}>
      <select className="btn" style={{ height: 24, fontSize: 11.5, maxWidth: 82 }} value={kind} title={archived ? '已归档：不参与评估' : '评分类型'}
        onChange={e => setKind(e.target.value as ScaleKind)}>
        {SCALE_KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
      </select>
      {kind === 'numeric' && (
        <span className="row" style={{ gap: 2 }}>
          <input className="input" style={{ width: 40, height: 24, textAlign: 'right' }} value={min} title="最小值" onChange={e => setMin(e.target.value)} />
          <span className="dim">–</span>
          <input className="input" style={{ width: 40, height: 24, textAlign: 'right' }} value={max} title="最大值" onChange={e => setMax(e.target.value)} />
        </span>
      )}
      {kind === 'categorical' && (
        <input className="input" style={{ width: 112, height: 24 }} value={cats} title="分类档位（名字=分值，逗号分隔）"
          placeholder="好=1, 一般=0.6, 差=0" onChange={e => setCats(e.target.value)} />
      )}
      {kind === 'text' && (
        <input className="input" style={{ width: 112, height: 24 }} value={desc} title="文本量表的说明（自由文本不打分）"
          placeholder="说明这个评估器该写什么样的文本" onChange={e => setDesc(e.target.value)} />
      )}
      {dirty && <button className="btn btn-ghost" style={{ height: 24 }} disabled={busy} onClick={() => void save()}>{busy ? '保存中…' : '保存'}</button>}
      <button className="btn btn-ghost" style={{ height: 24, fontSize: 11 }} disabled={busy}
        title={archived ? '取消归档：重新参与评估' : '归档：保留历史评分，但不再参与评估'}
        onClick={() => void save({ archived: !archived })}>{archived ? '已归档 ↺' : '归档'}</button>
    </span>
  );
}

/** U8：真开关（乐观切换 + 失败回滚） */
function EnabledSwitch({ ev, onSaved }: { ev: XEvaluator; onSaved: (list: AEvaluator[]) => void }) {
  const [on, setOn] = useState(ev.enabled);
  const [busy, setBusy] = useState(false);
  const flip = async () => {
    const next = !on;
    setOn(next); setBusy(true);
    try {
      onSaved(await saveEvaluatorConfig({ name: ev.name, enabled: next, threshold: ev.threshold, scale: ev.scale }));
      toast((next ? '已启用 ' : '已停用 ') + ev.name);
    } catch (e) {
      setOn(!next); // 回滚
      toast('切换失败：' + String((e as Error).message ?? e));
    } finally { setBusy(false); }
  };
  return (
    <button role="switch" aria-checked={on} aria-label={(on ? '停用 ' : '启用 ') + ev.name} disabled={busy}
      className="btn btn-ghost" style={{ height: 24, gap: 6, opacity: busy ? 0.6 : 1 }}
      title={on ? '点击停用' : '点击启用'} onClick={flip}>
      <span style={{ position: 'relative', width: 26, height: 14, borderRadius: 7, background: on ? 'var(--ok)' : 'var(--line)', transition: 'background .12s' }}>
        <span style={{ position: 'absolute', top: 1, left: on ? 13 : 1, width: 12, height: 12, borderRadius: '50%', background: '#fff', boxShadow: '0 1px 2px rgba(0,0,0,.25)', transition: 'left .12s' }} />
      </span>
      <span style={{ fontSize: 11.5, color: on ? 'var(--t2)' : 'var(--t3)' }}>{on ? '启用' : '停用'}</span>
    </button>
  );
}

/**
 * 「立即评估」：agentApi.evalRun 只发 {evaluator, from}（limit 由后端默认 10 条），
 * 这里要明确的 limit=50；agentApi 不在本次改动范围，所以沿用同文件里 /evaluator-configs
 * 那样的本地 fetch。
 */
async function runEvaluationsNow(limit = 50): Promise<{ scored?: number; errors?: string[] }> {
  const res = await fetch('/api/v1/evaluations/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ limit }),
  });
  if (!res.ok) throw new Error((await res.text()).trim().slice(0, 200) || `HTTP ${res.status}`);
  const j = await res.json() as { sum?: { scored?: number; errors?: string[] } };
  return j.sum ?? {};
}

// ---------- 作业配置（A14）：评多少（sampling）/ 评多晚（delay_ms）/ 评哪些（filter） ----------
// 抽屉而不是行内展开：dense 表格的行高不能因为配置项而跳动。

/** 行尾齿轮：只负责开关抽屉，表格里永远只有一个 24px 按钮的位置 */
function JobConfigEditor({ ev, onSaved }: { ev: XEvaluator; onSaved: (list: AEvaluator[]) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn btn-ghost" style={{ height: 24, fontSize: 12 }} data-testid="ev-job-open"
        title="评估设置：样本量 / 延迟 / 过滤条件" aria-label="评估设置" onClick={() => setOpen(true)}><Settings2 size={13} /></button>
      {open && <JobConfigDrawer ev={ev} onClose={() => setOpen(false)} onSaved={onSaved} />}
    </>
  );
}

/**
 * 作业配置抽屉。字段单位在边界上转换一次：延迟按分钟输入，提交时 ×60000 转毫秒。
 * `saved` 是上一次成功保存的基线：只提交改动过的字段（后端用指针区分「没传」与「显式清空」）。
 */
function JobConfigDrawer({ ev, onClose, onSaved }: { ev: XEvaluator; onClose: () => void; onSaved: (list: AEvaluator[]) => void }) {
  const [saved, setSaved] = useState<JobOptions>(ev.options ?? {});
  const [sampling, setSampling] = useState(ev.options?.sampling ? String(ev.options.sampling) : '');
  const [delayMin, setDelayMin] = useState(ev.options?.delay_ms ? String(ev.options.delay_ms / 60_000) : '');
  const [filter, setFilter] = useState(ev.options?.filter ?? '');
  const [templateId, setTemplateId] = useState(ev.options?.template_id ?? '');
  const [templates, setTemplates] = useState<EvalTemplate[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    evalTemplateApi.list().then(r => { if (alive) setTemplates(r.templates ?? []); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const save = async () => {
    const s = sampling.trim();
    // 空 = 用全局默认（后端 sampling=0 就是这个意思），不是「0%」也不是非法值
    if (s && !/^\d+$/.test(s)) { toast('采样填 0–100 的整数，留空用全局默认'); return; }
    const samplingN = s ? Number(s) : 0;
    if (samplingN > 100) { toast('采样填 0–100 的整数，留空用全局默认'); return; }
    const d = delayMin.trim();
    const delayN = d ? Number(d) : 0;
    if (!isFinite(delayN) || delayN < 0) { toast('延迟填 ≥0 的分钟数，留空表示不延迟'); return; }
    const delayMs = Math.round(delayN * 60_000);
    const f = filter.trim();
    const body: Parameters<typeof saveEvaluatorConfig>[0] = { name: ev.name, enabled: ev.enabled, threshold: ev.threshold };
    if (samplingN !== (saved.sampling ?? 0)) body.sampling = samplingN;
    if (delayMs !== (saved.delay_ms ?? 0)) body.delay_ms = delayMs;
    if (f !== (saved.filter ?? '')) body.filter = f;
    if (templateId !== (saved.template_id ?? '')) body.template_id = templateId;
    setBusy(true);
    try {
      onSaved(await saveEvaluatorConfig(body));
      setSaved({ ...saved, sampling: samplingN, delay_ms: delayMs, filter: f, template_id: templateId });
      toast(`${ev.name} 作业配置已保存`);
    } catch (e) { toast('保存失败：' + errText(e)); } finally { setBusy(false); }
  };

  return (
    <Drawer title={`评估配置 · ${ev.name}`} onClose={onClose} width={460}>
      <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="dim" style={{ fontSize: 11.5 }}>这三项决定评多少、延迟多久、评哪些链路；留空表示使用默认设置。</div>
        <Field label="采样比例" hint="只评估这个百分比的链路">
          <input className="input" data-testid="ev-job-sampling" inputMode="numeric" placeholder="100（默认全部）"
            style={{ height: 28, width: 140 }} value={sampling} onChange={e => setSampling(e.target.value)} />
        </Field>
        <Field label="延迟评估（分钟）" hint="只评估已结束 N 分钟的链路，等上游数据写完">
          <input className="input" data-testid="ev-job-delay" inputMode="decimal" placeholder="0（不延迟）"
            style={{ height: 28, width: 140 }} value={delayMin} onChange={e => setDelayMin(e.target.value)} />
        </Field>
        <Field label="过滤条件" hint="与链路搜索框相同的筛选写法">
          <input className="input mono" data-testid="ev-job-filter" placeholder="service:pay-agent status:error"
            style={{ height: 28 }} value={filter} onChange={e => setFilter(e.target.value)} />
        </Field>
        <Field label="评估模板（可选）" hint="仅 LLM 评估器生效；不选则使用内置评审提示词">
          <select className="input" data-testid="ev-job-template" value={templateId} style={{ height: 28 }}
            onChange={e => setTemplateId(e.target.value)}>
            <option value="">内置评审提示词（不绑定模板）</option>
            {templates.map(t => <option key={t.id} value={t.id}>{t.name} v{t.version}</option>)}
          </select>
        </Field>
        <Field label="评估范围" hint="当前版本只评估实时新链路，历史回填暂未开放">
          {/* 后端目前只存不用 time_scope：禁用 + 单选项，不给「回填」这种假选项 */}
          <select className="input" data-testid="ev-job-time-scope" disabled defaultValue="" title="当前版本只做实时评估" style={{ height: 28 }}>
            <option value="">仅实时新链路</option>
          </select>
        </Field>
        <div className="row" style={{ gap: 8, paddingTop: 4 }}>
          <button className="btn btn-primary" data-testid="ev-job-save" disabled={busy} onClick={() => void save()}>{busy ? '保存中…' : '保存评估配置'}</button>
          <span className="dim" style={{ fontSize: 11 }}>只保存改动过的项</span>
        </div>
      </div>
    </Drawer>
  );
}

// ---------- 评估趋势（A2）：GET /evaluations/series?group_by=evaluator ----------
interface EvalSeriesPoint { ts_ms: number; groups: { key: string; count: number; passed: number; avg: number }[] }

/** 每个评估器一条通过率（%）线；空桶（count=0）不画，否则会掉到 0% */
function toPassRateSeries(points: EvalSeriesPoint[]): { name: string; points: MetricPoint[] }[] {
  const order: string[] = [];
  const byKey = new Map<string, MetricPoint[]>();
  for (const p of points) {
    for (const g of p.groups ?? []) {
      if (!g?.key || !g.count) continue;
      if (!byKey.has(g.key)) { byKey.set(g.key, []); order.push(g.key); }
      byKey.get(g.key)!.push({ ts: Number(p.ts_ms), value: (g.passed / g.count) * 100 });
    }
  }
  return order.map(k => ({ name: k, points: byKey.get(k)! }));
}


export default function Quality() {
  const nav = useNavigate();
  const [spQ, setSpQ] = useSearchParams();
  const systemParam = spQ.get('namespace') ?? '';
  const [winObj, setWinObj] = useUrlState({ win: '24h' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v });
  const [tab, setTab] = useHashTab('evals');
  // X2：prompts 与 experiments 合并成一个 tab（内部二级 seg）。
  // 老链接 ?tab=prompts / ?tab=experiments 原样复用：二级选中状态就是 tab 值本身，
  // 所以两条旧 URL 既能直达，侧栏也会高亮到各自那一项。
  const mergedTab = tab === 'prompts' || tab === 'experiments';
  const subTab = tab === 'experiments' ? 'experiments' : 'prompts';
  // 从实验列表点「prompt 名 @ 版本」跳过来时 URL 带 ?prompt=&version=（页面只拿它高亮那一行，
  // 其它未知参数一律忽略：带什么参数都不影响本页行为）。
  const linkedPrompt = spQ.get('prompt') ?? '';
  const linkedVersion = spQ.get('version') ?? '';
  // label 筛选是 Prompt 版本 tab 的状态，但 hook 必须在组件顶层：URL 里只写 production/latest，
  // 'all' 与非法值都归一到 'all'（不写进 URL，默认值由 useUrlState 自己删参）。
  const [plUrl, setPlUrl] = useUrlState(PROMPT_LABEL_URL);
  const labelFilter: LabelFilter = plUrl.label === 'production' || plUrl.label === 'latest' ? plUrl.label : 'all';
  const setLabelFilter = (v: LabelFilter) => setPlUrl({ label: v === 'all' ? '' : v });
  // B3：Prompt / 数据集 两棵文件夹树。选中的节点进 URL（?folder=），右侧列表按它过滤；
  // 点数据集节点顺带切到「数据集与实验」，不然点了没反应。
  const fds = useFolders();
  const [fdUrl] = useUrlState(FOLDER_URL);
  const folderSel = parseFolderParam(fdUrl.folder);
  const pickFolder = (sel: FolderSel | null) => {
    // 一次写入 folder + tab：之前先 setFdUrl 再 setTab，setTab 会用旧的 search
    // 重建 URL，把刚写进去的 folder 又抹掉（点文件夹看起来没反应）。
    const next = new URLSearchParams(spQ);
    if (!sel) {
      next.delete('folder');
    } else {
      next.set('folder', folderParam(sel));
      next.set('tab', sel.kind === 'prompts' ? 'prompts' : 'experiments');
    }
    setSpQ(next, { replace: true });
  };
  const [evs, setEvs] = useState<XEvaluator[]>([]);
  const [scores, setScores] = useState<AScore[]>([]);
  const [scoresTotal, setScoresTotal] = useState(0);
  const [prompts, setPrompts] = useState<APrompt[]>([]);
  const [agentFilter, setAgentFilter] = useState('');
  const serviceSel = spQ.get('service') ?? '';
  const setServiceSel = (v: string) => {
    const next = new URLSearchParams(spQ);
    if (v) next.set('service', v); else next.delete('service');
    setSpQ(next, { replace: true });
  };
  const [services, setServices] = useState<string[]>([]);
  useEffect(() => {
    setAgentFilter('');
  }, [serviceSel, win]);
  const [exps, setExps] = useState<AExperiment[]>([]);
  // D2：对比选中的实验 id。空数组＝还没选，页面默认对比最近两个（不写回 state，
  // 用户一旦手选就以他的手选为准）。
  const [cmpIds, setCmpIds] = useState<string[]>([]);
  const [dlg, setDlg] = useState<'' | 'prompt' | 'dataset' | 'exp'>('');
  // C2：依赖抽屉。只存 name+version，依赖内容由抽屉自己去读（读的是当下的真相）。
  const [depsOf, setDepsOf] = useState<{ name: string; version: string } | null>(null);
  // P2：Prompt 详情抽屉（指标 + 全部版本正文）与导入 JSON
  const [promptDetail, setPromptDetail] = useState('');
  const [pImport, setPImport] = useState<string | null>(null);
  const [pImportErr, setPImportErr] = useState('');
  const [pImportBusy, setPImportBusy] = useState(false);
  const [protectedLabels, setProtectedLabels] = useState<Record<string, string[]>>({});
  const [ef, setEf] = useState({ name: '', dataset: '', prompt: '', version: '', model: '' });
  const [diffA, setDiffA] = useState('');
  const [fail, setFail] = useState<AScore | null>(null);
  const [diffB, setDiffB] = useState('');
  const [pf, setPf] = useState({ name: '', version: 'v1', body: '', commit_message: '', tags: '', temperature: '', max_tokens: '' });
  const [df, setDf] = useState({ name: '', query: '' });
  const [formErr, setFormErr] = useState('');
  const [stats, setStats] = useState<{ evaluator: string; count: number; passed: number; avg_score: number }[]>([]);
  const [trend, setTrend] = useState<{ ts_ms: number; count: number; passed: number }[]>([]);
  // A2：新接口 /evaluations/series 的每条线；接口未就绪时退回上面的 trend
  const [evalSeries, setEvalSeries] = useState<{ name: string; points: MetricPoint[] }[]>([]);
  const [seriesErr, setSeriesErr] = useState('');
  const [imp, setImp] = useState<{ id: string; name: string } | null>(null);
  const [impCsv, setImpCsv] = useState('');
  const [impRes, setImpRes] = useState<{ imported: number; skipped: number; errors: string[] } | null>(null);
  const [impErr, setImpErr] = useState('');
  const [impBusy, setImpBusy] = useState(false);
  const [judgeMode, setJudgeMode] = useState('');
  const [runs, setRuns] = useState<{ id: string; evaluator: string; status: string; total: number; passed: number; avg_score?: number; started_ms?: number; finished_ms?: number }[]>([]);
  const [datasets, setDatasets] = useState<{ id: string; name?: string; size?: number; query?: string; from_ms?: number; to_ms?: number; created_ms?: number }[]>([]);
  // P0-3 数据集条目：抽屉（列表/编辑/删除/跑一次）+ 「从链路加入」
  const [itemsDs, setItemsDs] = useState<{ id: string; name: string } | null>(null);
  const [dsItems, setDsItems] = useState<ADatasetItem[]>([]);
  const [dsItemsErr, setDsItemsErr] = useState('');
  const [dsItemsBusy, setDsItemsBusy] = useState(false);
  const [editItem, setEditItem] = useState<ADatasetItem | null>(null);
  const [histItem, setHistItem] = useState<ADatasetItem | null>(null);
  const [editForm, setEditForm] = useState({ input: '', expected: '' });
  const [addOpen, setAddOpen] = useState(false);
  const [addTrace, setAddTrace] = useState('');
  const [addErr, setAddErr] = useState('');
  const [recent, setRecent] = useState<{ trace_id: string; service?: string; preview_in?: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [runBusy, setRunBusy] = useState(false);

  // D1：新建实验时能从已保存的 prompt 版本里选（数据来自 /prompts，和 Prompt 版本 tab 同一份）。
  // 下拉里避开同名多版本：/prompts 已按名称聚好，每个名称一项；版本下拉展开它自己的 versions。
  const promptNames = prompts.map(p => p.name);
  const promptVersions = (name: string) =>
    prompts.filter(p => p.name === name).flatMap(p => (p.versions ?? []).map(v => v.version));
  useEffect(() => {
    if (!promptDetail) return;
    let alive = true;
    promptProtectedApi.list().then(r => { if (alive) setProtectedLabels(r.labels ?? {}); }).catch(() => {});
    return () => { alive = false; };
  }, [promptDetail]);

  // B3：左侧窄栏（两个 tab 共用同一个节点）+ 数据集按文件夹过滤后的行。
  const folderPane = (
    <FolderPane
      state={fds.state}
      sel={folderSel}
      items={{ prompts: promptNames, datasets: datasets.map(d => d.id) }}
      busy={fds.busy}
      err={fds.err}
      onSelect={pickFolder}
      onSave={(kind, list) => void fds.saveFolders(kind, list)}
      onReload={() => void fds.reload()}
      visibleKind={subTab === 'prompts' ? 'prompts' : 'datasets'}
    />
  );
  const shownDatasets = datasets.filter(d =>
    matchFolder(fds.state.datasets.assign, fds.state.datasets.folders, folderSel?.kind === 'datasets' ? folderSel : null, d.id));

  useEffect(() => {
    let alive = true; setLoading(true);
    Promise.all([agentApi.evaluators(win, systemParam || undefined), agentApi.scores(win, serviceSel, systemParam || undefined), agentApi.prompts(), agentApi.experiments(), agentApi.datasets()])
      .then(([e, s, p, x, ds]) => {
        if (!alive) return;
        const ev: { stats?: typeof stats; series?: typeof trend; judge?: { mode?: string }; runs?: typeof runs } = e as never;
        setEvs(e.evaluators ?? []); setScores(s.scores ?? []); setScoresTotal(s.total ?? (s.scores ?? []).length); setPrompts(p.prompts ?? []); setExps(x.experiments ?? []); setDatasets(ds.datasets ?? []);
        setStats(ev.stats ?? []); setTrend(ev.series ?? []); setJudgeMode(ev.judge?.mode ?? ''); setRuns(ev.runs ?? []);
      })
      .catch(e => { if (alive) setErr(String((e as Error).message ?? e).replace(/^\d{3}\s*/, '')); })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win, serviceSel, systemParam]);

  // 服务下拉的候选（来自 /services，避免只列本页出现过的服务）
  useEffect(() => {
    let alive = true;
    agentApi.services(win, undefined, { limit: 500 }).then(r => { if (alive) setServices((r.services ?? []).map(s => s.service).filter(Boolean)); }).catch(() => {});
    return () => { alive = false; };
  }, [win]);

  // A2：通过率趋势（每个评估器一条线）。接口 404/500 时只记错，不影响整页
  useEffect(() => {
    let alive = true;
    const q = new URLSearchParams({ from: win, group_by: 'evaluator', step_ms: '60000' });
    fetch('/api/v1/evaluations/series?' + q.toString())
      .then(async r => { if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json() as { points?: EvalSeriesPoint[] }; })
      .then(j => {
        if (!alive) return;
        setSeriesErr(''); setEvalSeries(toPassRateSeries(j.points ?? []));
      })
      .catch((e: Error) => { if (!alive) return; setSeriesErr(e.message); setEvalSeries([]); });
    return () => { alive = false; };
  }, [win]);

  // P0-3：数据集条目抽屉（GET/POST/PATCH/DELETE /datasets/{id}/items）
  const loadItems = async (id: string) => {
    setDsItemsBusy(true); setDsItemsErr('');
    try {
      const j = await agentApi.datasetItems(id);
      setDsItems(j.items ?? []);
    } catch (e) { setDsItemsErr(errText(e)); }
    finally { setDsItemsBusy(false); }
  };
  // 条目数就是数据集 size：改完条目列表后一并刷新，不然列表里的“样本”是旧的
  const refreshDatasets = async () => {
    try { setDatasets((await agentApi.datasets()).datasets ?? []); } catch { /* ignore */ }
  };
  const openItems = (ds: { id: string; name: string }) => {
    setItemsDs(ds); setDsItems([]); setDsItemsErr(''); setAddOpen(false);
    void loadItems(ds.id);
  };
  const runItem = async (it: ADatasetItem) => {
    if (!itemsDs) return;
    try {
      const j = await agentApi.runDatasetItem(itemsDs.id, it.id);
      setDsItems(prev => prev.map(x => (x.id === it.id ? j.item : x)));
      const n = j.scores?.length ?? 0;
      toast(`已跑一次：${n} 个评估器出分${j.warnings?.length ? ' · ' + j.warnings[0] : ''}`);
    } catch (e) { toast('跑失败：' + errText(e)); }
  };
  const archiveItem = async (it: ADatasetItem) => {
    if (!itemsDs) return;
    try {
      const j = await agentApi.deleteDatasetItem(itemsDs.id, it.id);
      setDsItems(prev => prev.map(x => (x.id === it.id ? j.item : x)));
      toast('已删除（状态置 archived，实验不再计入）');
      void refreshDatasets();
    } catch (e) { toast('删除失败：' + errText(e)); }
  };
  const saveItem = async () => {
    if (!itemsDs || !editItem) return;
    try {
      const j = await agentApi.patchDatasetItem(itemsDs.id, editItem.id, { input: editForm.input, expected: editForm.expected });
      setDsItems(prev => prev.map(x => (x.id === editItem.id ? j.item : x)));
      setEditItem(null); toast('已保存');
    } catch (e) { toast('保存失败：' + errText(e)); }
  };
  // 「从链路加入」弹窗：
  const loadRecent = async () => {
    try {
      const j = await agentApi.tracesQuery(win, '', 5);
      setRecent((j.traces ?? []).map(t => ({ trace_id: t.trace_id, service: t.service, preview_in: t.preview_in })));
    } catch { setRecent([]); }
  };
  const addFromTrace = async () => {
    if (!itemsDs) return;
    const id = addTrace.trim();
    if (!id) { setAddErr('请填 trace_id，或从下面挑一条'); return; }
    try {
      const j = await agentApi.addDatasetItem(itemsDs.id, { source_trace_id: id });
      setDsItems(prev => [...prev, j.item]);
      setAddOpen(false); setAddTrace(''); setAddErr('');
      toast('已加入 1 条来自链路的样本');
      void refreshDatasets();
    } catch (e) { setAddErr(errText(e)); }
  };

  // A3：CSV 导入（Paste 或选文件）→ POST /datasets/{id}/items/import
  const importCsv = async () => {
    if (!imp) return;
    setImpBusy(true); setImpErr(''); setImpRes(null);
    try {
      const res = await fetch(`/api/v1/datasets/${encodeURIComponent(imp.id)}/items/import`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ csv: impCsv }),
      });
      if (!res.ok) throw new Error((await res.text()).trim().slice(0, 200) || `HTTP ${res.status}`);
      const j = await res.json() as { imported?: number; skipped?: number; errors?: string[] };
      const r = { imported: Number(j.imported ?? 0), skipped: Number(j.skipped ?? 0), errors: Array.isArray(j.errors) ? j.errors.map(String) : [] };
      setImpRes(r);
      toast(`已导入 ${r.imported} 条${r.skipped ? `，跳过 ${r.skipped} 条` : ''}`);
      // 列表刷新失败不回滚导入结果（导入已经成功，不能报成失败）
      try { setDatasets((await agentApi.datasets()).datasets ?? []); } catch { /* ignore */ }
    } catch (e) { setImpErr('导入失败：' + String((e as Error).message ?? e)); }
    finally { setImpBusy(false); }
  };

  // 「立即评估」：限 50 条未评分链路（后端把 >50 的 limit 当默认 10，所以这里写死 50）
  const runNow = async () => {
    setRunBusy(true);
    try {
      const sum = await runEvaluationsNow(50);
      toast(`已跑一次：${sum.scored ?? 0} 条评分${sum.errors?.length ? ' · ' + sum.errors[0] : ''}`);
      setScores((await agentApi.scores(win, serviceSel, systemParam || undefined)).scores ?? []);
    } catch (e) { toast('评估失败：' + errText(e)); } finally { setRunBusy(false); }
  };

  return (
    <PageWrap>
      {/* 评分条数只属于「评估器」页；Prompt / 数据集与实验页顶部再挂「N 条评分」与当前内容无关（Langfuse 同样不展示） */}
      <TitleRow title={tab === 'prompts' ? 'Prompt' : tab === 'experiments' ? '数据集与实验' : tab === 'scores' ? '评分记录' : '评估器'} actions={mergedTab ? undefined : (
        <span className="dim" style={{ fontSize: 12 }}>{nf(scoresTotal || scores.length)} 条评分{(scoresTotal || 0) > scores.length ? `（最近 ${scores.length} 条）` : ''}</span>
      )} />
      {!mergedTab && (
        <TabRow
          tabs={[['evals', '评估器', evs.length], ['scores', '评分记录', scores.length]]}
          value={tab}
          onChange={setTab}
        />
      )}
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {mergedTab && (
          <div className="row" style={{ gap: 8, marginBottom: 10 }}>
            <div className="seg" role="group" aria-label="Prompt 与数据集/实验切换">
              <button className={subTab === 'prompts' ? 'on' : ''} aria-pressed={subTab === 'prompts'} onClick={() => setTab('prompts')}>Prompt 版本</button>
              <button className={subTab === 'experiments' ? 'on' : ''} aria-pressed={subTab === 'experiments'} onClick={() => setTab('experiments')}>数据集与实验</button>
            </div>
            {/* 上面的 tab 计数是 prompts + exps 的和，看不出构成；这里拆开写，tab 本身视觉不变 */}
            <span className="dim" style={{ fontSize: 11 }}>
              {prompts.length} Prompt · {exps.length} 实验
            </span>
          </div>
        )}
        {tab === 'evals' && stats.length > 0 && (
          <div className="kpis ev-kpis" style={{ marginBottom: 10 }}>
            {stats.map(st => (
              <Kpi key={st.evaluator} label={st.evaluator}
                value={pct((st.count ? st.passed / st.count : 0) * 100, 1)}
                tone={(st.count ? st.passed / st.count : 0) >= 0.8 ? 'neutral' : 'warn'}
                foot={`${st.count} 条 · 均分 ${st.avg_score.toFixed(2)}${judgeMode ? ' · ' + ({ 'rules-only': '规则', llm: 'LLM 评估', mock: '模拟' }[judgeMode] || judgeMode) : ''}`} />
            ))}
          </div>
        )}
        {tab === 'evals' && (() => {
          // 新接口无数据时退回旧的 /evaluations?series（单点/空都画：单点用柱状，不能整块隐藏）
          const lines = evalSeries.length ? evalSeries
            : trend.length ? [{ name: '通过率 %', points: trend.map(t => ({ ts: t.ts_ms, value: t.count ? (t.passed / t.count) * 100 : 0 })) }]
              : [];
          const maxPts = lines.reduce((m, l) => Math.max(m, l.points.length), 0);
          const single = maxPts === 1;
          return (
            <div style={{ marginBottom: 10 }}>
              <Card title="通过率趋势" sub={`${win} · 每个评估器一条线 · 每桶通过率 %`}>
                {loading ? <SkeletonRows n={2} /> : lines.length === 0 ? (
                  <Empty main="窗口内没有评分"
                    why={seriesErr ? `趋势暂不可用（${seriesErr}）· 评估任务每 60 秒运行一次，稍后再看` : '评估任务每 60 秒运行一次，产生评分后这里会出现通过率曲线'} />
                ) : (
                  <>
                    {single ? (
                      // 只有一个时间点时柱状图会挤成一根“彩色柱”、y 轴还按条数缩放（出现 600）。
                      // 直接用横向进度条：每个评估器一行，读数就是百分比。
                      <>
                        <div className="dim" style={{ fontSize: 11.5, marginBottom: 8 }}>窗口内只有 1 个时间点（评分太少），按通过率列表显示</div>
                        {lines.map(l => {
                          const v = Math.max(0, Math.min(100, l.points[0]?.value ?? 0));
                          return (
                            <div key={l.name} className="row" style={{ gap: 8, marginBottom: 6 }}>
                              <span style={{ width: 150, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={l.name}>{l.name}</span>
                              <div style={{ flex: 1, height: 8, background: 'var(--surface-3)', borderRadius: 4, overflow: 'hidden' }}>
                                <div style={{ width: v + '%', height: 8, background: 'var(--primary)', borderRadius: 4 }} />
                              </div>
                              <span className="num" style={{ width: 56, textAlign: 'right', fontSize: 12 }}>{v.toFixed(1)}%</span>
                            </div>
                          );
                        })}
                      </>
                    ) : (
                      <Chart height={150} range={winToRange(win)}
                        series={lines.map(l => ({ name: l.name, points: l.points, chart: 'line' as const }))} />
                    )}
                  </>
                )}
              </Card>
            </div>
          );
        })()}
        {tab === 'evals' && (
          <Card title="评估器" sub="按当前阈值判定通过 / 不通过"
            right={
              <button className="btn btn-ghost" data-testid="ev-job-run" disabled={runBusy} onClick={() => void runNow()}
                title="对当前时间窗最多 50 条未评分链路跑一次评估">{runBusy ? '评估中…' : '立即评估'}</button>
            }>
            {err ? <ErrorState msg={err} onRetry={() => setWin(win)} /> : loading ? <SkeletonRows n={6} /> : evs.length === 0 ? <Empty main="没有评估器" why="确认评估任务已启用" /> : (
              <Table<XEvaluator>
                dense
                widths={{ name: '14%', kind: '7%', description: '20%', scale: '24%', stats: '15%', threshold: '8%', enabled: '7%', job: '5%' }}
                cols={[
                  { key: 'name', label: '评估器', render: r => (
                    <span className="row" style={{ gap: 6, opacity: r.scale?.archived ? 0.55 : 1 }}>
                      <span className="mono">{r.name}</span>
                      {r.scale?.archived && <Pill state="plain">已归档</Pill>}
                    </span>
                  ) },
                  { key: 'kind', label: '类型', render: r => <Pill state="plain">{r.kind === 'llm' ? 'LLM 评估' : '规则'}</Pill> },
                  { key: 'description', label: '说明' },
                  { key: 'scale', label: '评分类型', render: r => <ScaleEditor ev={r} onSaved={setEvs} /> },
                  { key: 'stats', label: '窗口内', render: r => {
                    const st = stats.find(x => x.evaluator === r.name);
                    if (!st) return <span className="dim">0 条</span>;
                    const rate = st.count ? (st.passed / st.count) * 100 : 0;
                    return <span>{nf(st.count)} 条 · 通过 {rate.toFixed(1)}%</span>;
                  } },
                  { key: 'threshold', label: '通过线', right: true, render: r => (
                    <input className="input" style={{ width: 56, height: 24, textAlign: 'right' }} defaultValue={r.threshold}
                      aria-label={`${r.name} 通过线`} title="通过线：得分 ≥ 此值记为通过"
                      onBlur={async e => {
                        const input = e.currentTarget;
                        const v = Number(input.value);
                        if (!isFinite(v) || v <= 0 || v > 1) { input.value = String(r.threshold); toast('阈值需在 (0,1]'); return; }
                        try { setEvs(await saveEvaluatorConfig({ name: r.name, enabled: r.enabled, threshold: v, scale: r.scale })); toast('已保存阈值'); }
                        catch (err) { input.value = String(r.threshold); toast('保存失败：' + String((err as Error).message)); }
                      }} />
                  ) },
                  { key: 'enabled', label: '状态', render: r => (r.scale?.archived
                    ? <span title="已归档：不参与评估，历史评分保留"><Pill state="plain">已归档</Pill></span>
                    : <EnabledSwitch ev={r} onSaved={setEvs} />) },
                  // 齿轮列固定为 24px 按钮，配置项在 fixed 抽屉里——dense 表格的行高不会因为作业配置而跳动
                  { key: 'job', label: '配置', render: r => <JobConfigEditor ev={r} onSaved={setEvs} /> },
                ]}
                rows={evs}
              />
            )}
          </Card>
        )}
        {tab === 'evals' && (
          <>
            <div style={{ height: 10 }} />
            <EvalTemplatesPanel />
            <div style={{ height: 10 }} />
            <Card title="运行日志" sub="最近 30 次评估批次（含 total / 通过 / 均分）">
              {runs.length === 0 ? <Empty main="还没有评估运行记录" why="评估任务每 60 秒运行一次，或点「立即评估」触发一次" /> : (
                <Table<typeof runs[number]> dense
                  cols={[
                    { key: 'started_ms', label: '开始', render: r => (r.started_ms ? ts(r.started_ms) : '—') },
                    { key: 'evaluator', label: '评估器', render: r => <span className="mono">{r.evaluator}</span> },
                    { key: 'status', label: '状态', render: r => <Pill state={r.status === 'done' ? 'ok' : r.status === 'failed' ? 'bad' : 'plain'}>{r.status || '—'}</Pill> },
                    { key: 'total', label: '评分', right: true, render: r => nf(Number(r.total ?? 0)) },
                    { key: 'passed', label: '通过', right: true, render: r => nf(Number(r.passed ?? 0)) },
                    { key: 'avg_score', label: '均分', right: true, render: r => (r.avg_score != null ? Number(r.avg_score).toFixed(2) : '—') },
                    { key: 'took', label: '耗时', right: true, render: r => (r.finished_ms && r.started_ms ? `${Math.max(0, r.finished_ms - r.started_ms)}ms` : '—') },
                  ]}
                  rows={runs} />
              )}
            </Card>
          </>
        )}
        {tab === 'scores' && (
          <Card title="评分记录" sub="通过/不通过用该评估器当时的阈值判定（与 KPI 同口径）"
            right={<div className="row" style={{ gap: 8 }}>
              <span className="dim" style={{ fontSize: 11.5 }}>服务</span>
              <select className="btn" style={{ height: 26 }} value={serviceSel} onChange={e => setServiceSel(e.target.value)}>
                <option value="">全部</option>
                {services.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
              <span className="dim" style={{ fontSize: 11.5 }}>智能体</span>
              <select className="btn" style={{ height: 26 }} value={agentFilter} onChange={e => setAgentFilter(e.target.value)}>
                <option value="">全部</option>
                {[...new Set(scores.map(x => x.agent).filter(Boolean))].map(a => <option key={a} value={a}>{a}</option>)}
              </select>
            </div>}>
            {loading ? <SkeletonRows n={6} /> : scores.length === 0 ? <Empty main="还没有评分" why="评估任务每 60 秒运行一次，稍后再看" /> : (
              <Table<AScore>
                dense
                rowTone={r => (isScorePassed(r) ? 'ok' : 'bad')}
                cols={[
                  { key: 'evaluator', label: '评估器' },
                  { key: 'label', label: '结论', render: r => <Pill state={isScorePassed(r) ? 'ok' : 'bad'}>{scoreLabelText(r.label)}</Pill> },
                  { key: 'score', label: '得分', right: true, sortable: true, render: r => `${r.score.toFixed(2)} / ${(r.threshold ?? 0.7).toFixed(2)}` },
                  { key: 'service', label: '服务', render: r => <span className="mono">{r.service || '—'}</span> },
                  { key: 'agent', label: '智能体', render: r => r.agent || '—' },
                  { key: 'model', label: '模型', render: r => r.model || '—' },
                  { key: 'prompt_version', label: 'Prompt 版本', render: r => r.prompt_version || '—' },
                  { key: 'trace_id', label: '链路', render: r => <span className="mono">{r.trace_id.slice(0, 14)}</span> },
                ]}
                rows={agentFilter ? scores.filter(x => x.agent === agentFilter) : scores}
                onRow={r => setFail(r)}
              />
            )}
          </Card>
        )}
        {subTab === 'experiments' && mergedTab && (<>
          <FolderLayout pane={folderPane}>
          <Card title="数据集" sub={folderSel?.kind === 'datasets' ? `已按文件夹过滤：${shownDatasets.length} 个（共 ${datasets.length} 个）` : `用于回归测试的固定样本 · ${shownDatasets.length} 个`}
            right={datasets.length > 0 ? <button className="btn btn-ghost" onClick={() => { setFormErr(''); setDlg('dataset'); }}>+ 新建数据集</button> : undefined}>
            {shownDatasets.length === 0 ? <Empty
              main={folderSel?.kind === 'datasets' ? '这个文件夹下还没有数据集' : '还没有数据集'}
              why={folderSel?.kind === 'datasets'
                ? '换一个文件夹节点（或「未归类」），或先采样一个数据集再用行尾的「归属」下拉归类'
                : '数据集是回归测试的固定样本：按当前时间窗采样一次，之后改 Prompt 也能用同一批样本对比'}
              action={<button className="btn btn-primary" onClick={() => { setFormErr(''); setDlg('dataset'); }}>+ 新建数据集</button>} /> : (
              <Table dense
                cols={[
                  { key: 'id', label: 'ID', render: r => <span className="mono">{String(r.id).slice(0, 16)}</span> },
                  { key: 'name', label: '名称', render: r => (
                    // 点名称开条目抽屉：样本能看、能改、能删、能跑，才叫数据集
                    <button type="button" className="link" onClick={() => openItems({ id: String(r.id), name: String(r.name ?? r.id) })} title="查看 / 编辑数据集条目">
                      {String(r.name ?? '—')}
                    </button>
                  ) },
                  { key: 'size', label: '样本', right: true, render: r => (r.size != null ? String(r.size) : '—') },
                  { key: 'query', label: '查询', render: r => String(r.query || '全部') },
                  { key: 'window', label: '窗口', render: r => (Number(r.from_ms) ? `${new Date(Number(r.from_ms)).toLocaleTimeString('zh-CN', { hour12: false })}` : '—') },
                ]}
                rows={shownDatasets as unknown as Record<string, unknown>[]}
                rowActions={r => (
                  <span className="row" style={{ gap: 4 }}>
                    {/* B3：数据集归属（键是数据集 id：名称允许重名） */}
                    <select className="btn" data-testid="fd-assign" data-kind="datasets" data-key={String(r.id)}
                      title="归到文件夹" style={{ height: 22, fontSize: 11.5 }}
                      value={fds.state.datasets.assign[String(r.id)] ?? ''}
                      onChange={e => void fds.assignItem('datasets', String(r.id), e.target.value)}>
                      {folderOptions(fds.state.datasets.folders).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                    </select>
                    <button className="btn btn-ghost" style={{ height: 22 }}
                      onClick={() => openItems({ id: String(r.id), name: String(r.name ?? r.id) })}>
                      条目
                    </button>
                    <button className="btn btn-ghost" style={{ height: 22 }}
                      onClick={() => { setImp({ id: String(r.id), name: String(r.name ?? r.id) }); setImpCsv(''); setImpRes(null); setImpErr(''); }}>
                      快速导入 CSV
                    </button>
                  </span>
                )} />
            )}
          </Card>
          <div style={{ height: 10 }} />
          <Card title="离线实验" sub="数据集 × 变体 × 指标对比" right={exps.length > 0 ? (
            <span className="row" style={{ gap: 6 }}>
              <button className="btn btn-ghost" onClick={() => { setFormErr(''); setDlg('dataset'); }}>+ 新建数据集</button>
              <button className="btn btn-ghost" onClick={() => { setFormErr(''); setDlg('exp'); }}>+ 新建实验</button>
            </span>
          ) : undefined}>
            {loading ? <SkeletonRows n={4} /> : exps.length === 0 ? <Empty main="还没有实验"
              why="选一个数据集 × 两个 Prompt 版本，就能跑一次离线对比（改 Prompt 前后谁更好）"
              action={<button className="btn btn-primary" onClick={() => { setFormErr(''); setDlg('exp'); }}>+ 新建实验</button>} /> : (
              <Table<AExperiment> dense cols={[
                { key: 'id', label: '实验' },
                { key: 'name', label: '名称', render: r => r.name || '—' },
                { key: 'dataset', label: '数据集', render: r => r.dataset || '—' },
                // D1：实验绑定的 prompt 版本。没绑定时写「未绑定」——不拿“最新版本”冒充，
                // 也不能显示成空（空看起来像回显丢了）。
                { key: 'prompt', label: 'Prompt 绑定', render: r => (r.prompt_version
                  ? <a className="mono" data-testid="exp-prompt-link"
                      href={`#/quality?tab=prompts&prompt=${encodeURIComponent(r.prompt_name ?? '')}&version=${encodeURIComponent(r.prompt_version ?? '')}`}
                      title={`跳到 Prompt 管理里的 ${r.prompt_name || '（未命名）'} ${r.prompt_version}（中键 / ⌘ 点击新标签打开）`}
                      onClick={e => {
                        // 行本身点开实验详情，这里只跳 Prompt 那一版
                        e.stopPropagation();
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                        e.preventDefault();
                        nav(`/quality?tab=prompts&prompt=${encodeURIComponent(r.prompt_name ?? '')}&version=${encodeURIComponent(r.prompt_version ?? '')}`);
                      }}>
                      {r.prompt_name || '（未命名）'} @ {r.prompt_version}
                    </a>
                  : <span className="dim" data-testid="exp-prompt-unbound">未绑定</span>) },
                { key: 'status', label: '状态', render: r => <Pill state={experimentStatusTone(r.status)}>{experimentStatusText(r.status)}</Pill> },
              ]} rows={exps} onRow={r => nav('/experiments/' + r.id)} />
            )}
          </Card>
          <div style={{ height: 10 }} />
          {/* D2：对比视图。默认对比最近两个实验（列表是 created_ms 倒序），手选后以手选为准。 */}
          <Card title="实验对比" sub="同一批题逐条对齐：左侧输入，每个实验一列输出与分数；缺的数值显示 —"
            right={exps.length > 1 ? (
              <select className="btn" multiple data-testid="exp-cmp-ids"
                size={Math.min(6, Math.max(2, exps.length))}
                title="多选：最多 4 个实验"
                value={cmpIds.length ? cmpIds : exps.slice(0, 2).map(e => e.id)}
                onChange={e => setCmpIds(Array.from(e.target.selectedOptions, o => o.value).slice(0, 4))}>
                {exps.map(e => (
                  <option key={e.id} value={e.id} disabled={cmpIds.length >= 4 && !cmpIds.includes(e.id)}>{e.name || e.id}</option>
                ))}
              </select>
            ) : undefined}>
            {exps.length < 2
              ? <Empty main="还没有可对比的实验" why="同一批题上跑两个变体（比如两个 Prompt 版本）才谈得上对比" />
              : <ExperimentCompareBoard ids={cmpIds.length ? cmpIds : exps.slice(0, 2).map(e => e.id)} />}
          </Card>
          </FolderLayout>
        </>)}
        {subTab === 'prompts' && mergedTab && (() => {
          // 发布字段（labels / tags / config / commit_message）是 P1-7 加的；APrompt.versions
          // 仍按老契约声明，这里按发布视图取用。
          const allVersions = prompts.flatMap(p => (p.versions ?? []) as APromptVersionRelease[]);
          const keyOf = (v: APromptVersion) => `${v.name}@${v.version}`;
          const pick = (k: string) => allVersions.find(v => keyOf(v) === k);
          const isProd = (v: APromptVersionRelease) => (v.labels ?? []).includes('production');
          const labelCounts = countByLabel(allVersions);
          // 默认 version 降序（v10 在 v9 前）+ label 筛选 + B3 的文件夹筛选；
          // 筛选值是 URL 里的 ?label= / ?folder= 的投影
          const shownVersions = sortVersionsDesc(allVersions.filter(v =>
            matchLabelFilter(v.labels, labelFilter)
            && matchFolder(fds.state.prompts.assign, fds.state.prompts.folders, folderSel?.kind === 'prompts' ? folderSel : null, v.name)));
          // 「按名称汇总」表与版本明细用同一条筛选，否则上面 0 行下面还有数据
          const shownPrompts = prompts.filter(p =>
            matchFolder(fds.state.prompts.assign, fds.state.prompts.folders, folderSel?.kind === 'prompts' ? folderSel : null, p.name));
          // 只移动 label 指针（POST set_label），不新建版本；后端会把它从同名 prompt 的其它
          // 版本上摘掉，所以成功后必须重拉列表，否则旧版本那一行还挂着同一个 label。
          const setLabel = async (v: APromptVersionRelease, label: string): Promise<boolean> => {
            try {
              await agentApi.setPromptLabel(v.name, label, v.version);
              setPrompts((await agentApi.prompts()).prompts ?? []);
              toast(`已把 ${label} 指向 ${v.version}`);
              return true;
            } catch (e) { toast(`设置 ${label} 失败：${errText(e)}`); return false; }
          };
          return (
            <FolderLayout pane={folderPane}>
            <Card title="Prompt 版本" sub="按名称聚合，可对比版本正文，并显示调用 / 错误 / 成本"
              right={<span className="row" style={{ gap: 6 }}>
                <button className="btn btn-ghost" style={{ height: 26 }} data-testid="prompt-import-open"
                  onClick={() => { setPImport(''); setPImportErr(''); }}>导入 JSON</button>
                <button className="btn btn-primary" style={{ height: 26 }} onClick={() => { setFormErr(''); setDlg('prompt'); }}>+ 新建版本</button>
              </span>}>
              {loading ? <SkeletonRows n={4} /> : allVersions.length === 0 ? <Empty main="还没有保存的 Prompt" why="可从一个链路详情里把输入模板另存为版本" /> : (
                <>
                  <div className="row" style={{ gap: 8, marginBottom: 8 }}>
                    <span className="dim" style={{ fontSize: 12 }}>版本对比</span>
                    <select className="btn" value={diffA} onChange={e => setDiffA(e.target.value)}>
                      <option value="">选 A</option>
                      {allVersions.map(v => <option key={'a' + keyOf(v)} value={keyOf(v)}>{v.name} {v.version}</option>)}
                    </select>
                    <select className="btn" value={diffB} onChange={e => setDiffB(e.target.value)}>
                      <option value="">选 B</option>
                      {allVersions.map(v => <option key={'b' + keyOf(v)} value={keyOf(v)}>{v.name} {v.version}</option>)}
                    </select>
                    <span className="spacer" />
                  </div>
                  {diffA && diffB && (
                    <div className="grid2" style={{ marginBottom: 10 }}>
                      {[diffA, diffB].map((k, i) => {
                        const v = pick(k);
                        return (
                          <div key={k} style={{ border: '1px solid var(--line)', borderRadius: 4, padding: 8 }}>
                            <div className="dim" style={{ fontSize: 11, marginBottom: 4 }}>
                              {i === 0 ? 'A' : 'B'} · {k} {v?.model ? `· ${v.model}` : ''}
                            </div>
                            <pre className="mono" style={{ margin: 0, fontSize: 11, whiteSpace: 'pre-wrap', maxHeight: 220, overflow: 'auto' }}>
                              {v?.body || '(这个版本没有保存正文)'}
                            </pre>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <div className="row" style={{ gap: 8, marginBottom: 4 }}>
                    <b style={{ fontSize: 12 }}>版本明细</b>
                    <LabelFilterBar value={labelFilter} counts={labelCounts} onChange={setLabelFilter} />
                    <span className="dim" style={{ fontSize: 11 }}>显示 {shownVersions.length}/{allVersions.length}</span>
                  </div>
                  <div className="dim" style={{ fontSize: 11.5, marginBottom: 6 }}>
                    发布标签指向线上使用的版本；SDK 可按标签获取正文
                  </div>
                  {shownVersions.length === 0 ? (
                    <Empty
                      main={folderSel?.kind === 'prompts' && labelFilter === 'all'
                        ? '这个文件夹下没有版本'
                        : labelFilter === 'all' ? '没有版本' : `没有带 ${labelFilter} 发布标签的版本`}
                      why={folderSel?.kind === 'prompts'
                        ? '换一个节点（或「未归类」），或用行尾的文件夹下拉把 Prompt 归到这个文件夹'
                        : '换一个筛选，或用行尾「标签」菜单把发布标签指向某个版本'}
                      action={folderSel?.kind === 'prompts'
                        ? <button className="btn" onClick={() => pickFolder(null)}>看全部文件夹</button>
                        : labelFilter === 'all' ? undefined
                          : <button className="btn" onClick={() => setLabelFilter('all')}>看全部版本</button>} />
                  ) : (
                  <Table<APromptVersionRelease> dense
                    rowTone={r => (linkedVersion && r.name === linkedPrompt && r.version === linkedVersion ? 'ok' : undefined)}
                    // 列宽固定（table-layout:fixed + colgroup）：名称不再被内容长的列挤窄，
                    // labels / label 指向 / commit / tags 长期为空也不占掉大块留白。
                    // 合计 66%，行尾动作列吃剩下的 34%（按 928px 表宽约 315px，四个控件需约 295px）。
                    // tags 给 11%：两个 11px pill「客服」「退款」连 padding/gap 约 76px，9% 时内容区不够会竖排。
                    widths={{
                      name: '11%', version: '6.5%', labels: '11.5%', label_evidence: '14%', commit: '11.5%', tags: '11.5%',
                    }}
                    cols={[
                      { key: 'name', label: '名称', render: r => <button className="lnk mono" title={`查看 ${r.name} 详情`} onClick={() => setPromptDetail(r.name)}>{r.name}</button> },
                      { key: 'version', label: '版本', render: r => <Pill state="plain">{r.version}</Pill> },
                      { key: 'labels', label: '发布标签', render: r => ((r.labels ?? []).length
                        ? <span className="row" style={{ gap: 4, flexWrap: 'wrap' }} title={(r.labels ?? []).join('、')}>{(r.labels ?? []).map(l => <LabelChip key={l} label={l} />)}</span>
                        : <span className="dim">—</span>) },
                      { key: 'label_evidence', label: '发布指向', render: r => <LabelEvidence labels={r.labels} version={r.version} created_ms={r.created_ms} /> },
                      { key: 'commit', label: '提交说明', render: r => (r.commit_message
                        ? <span title={r.commit_message}>{r.commit_message.length > 40 ? r.commit_message.slice(0, 40) + '…' : r.commit_message}</span>
                        : <span className="dim">—</span>) },
                      { key: 'tags', label: '分类标签', render: r => ((r.tags ?? []).length
                        ? <span className="row" style={{ gap: 4, flexWrap: 'wrap' }} title={(r.tags ?? []).join('、')}>{(r.tags ?? []).map(t => <Pill key={t} state="plain">{t}</Pill>)}</span>
                        : <span className="dim">—</span>) },
                    ]}
                    rows={shownVersions}
                    rowActions={r => ((r.created_ms ?? 0) === 0
                      // 只统计到使用量、没有正文的版本不能当 label 目标：后端会 404
                      ? <span style={ROW_ACTIONS_STYLE}>
                          <span className="dim" style={{ fontSize: 11 }}>未注册版本</span>
                          <LabelMenu name={r.name} version={r.version} labels={r.labels ?? []} registered={false} onSet={label => setLabel(r, label)} />
                        </span>
                      : <span style={ROW_ACTIONS_STYLE}>
                          {/* C2：这一版引用了几个别的版本。数字由正文现算，点开才问 /deps。 */}
                          <PromptDepsBadge name={r.name} version={r.version} body={r.body}
                            onOpen={() => setDepsOf({ name: r.name, version: r.version })} />
                          {/* B3：归属按 prompt 名称（同名多个版本共用一个文件夹） */}
                          <select className="btn" data-testid="fd-assign" data-kind="prompts" data-key={r.name}
                            title="把整个 prompt（所有版本）归到文件夹"
                            style={{ height: 24, fontSize: 11.5, maxWidth: '100%', minWidth: 0 }}
                            value={fds.state.prompts.assign[r.name] ?? ''}
                            onChange={e => void fds.assignItem('prompts', r.name, e.target.value)}>
                            {folderOptions(fds.state.prompts.folders).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                          </select>
                          {/* 行内保留一键发布（既有回归脚本 ui-plan5 按「设为生产」文案断言）；完整 label 操作在右侧菜单里 */}
                          <button className="btn btn-ghost" style={{ height: 24 }} disabled={isProd(r)}
                            title={isProd(r) ? '已经是线上生效版本' : '把 production 标签指向这一版'}
                            onClick={() => void setLabel(r, 'production')}>{isProd(r) ? '已是生产' : '设为生产'}</button>
                          <LabelMenu name={r.name} version={r.version} labels={r.labels ?? []} registered onSet={label => setLabel(r, label)} />
                        </span>)} />
                  )}
                  <div className="row" style={{ gap: 6, margin: '12px 0 4px' }}>
                    <b style={{ fontSize: 12 }}>按名称汇总的使用量</b>
                    <span className="dim" style={{ fontSize: 11 }}>调用/错误/成本来自真实链路 · {shownPrompts.length}/{prompts.length} 个 prompt</span>
                  </div>
                  <Table<APrompt> dense
                    cols={[
                      { key: 'name', label: '名称', render: r => <button className="lnk mono" title={`查看 ${r.name} 详情`} onClick={() => setPromptDetail(r.name)}>{r.name}</button> },
                      { key: 'versions', label: '版本', render: r => <span className="row" style={{ gap: 4 }}>{(r.versions ?? []).map(v => <Pill key={v.version} state="plain">{v.version}</Pill>)}</span> },
                      { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(Number(r.count ?? 0)) },
                      { key: 'errors', label: '错误', right: true, sortable: true, render: r => (r.errors ? <span style={{ color: 'var(--bad)' }}>{nf(r.errors)}</span> : '0') },
                      { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => `${usd(Number(r.cost_usd ?? 0))}` },
                      { key: 'unused', label: '状态', render: r => {
                        const saved = (r.versions ?? []).some(v => Number((v as APromptVersionRelease).created_ms ?? 0) > 0);
                        if (!saved) return <Pill state="warn">未注册</Pill>;
                        return r.unused ? <Pill state="plain">暂无调用</Pill> : <Pill state="ok">使用中</Pill>;
                      } },
                    ]}
                    rows={shownPrompts} />
                </>
              )}
            </Card>
            </FolderLayout>
          );
        })()}
      </div>

      {fail && (
        <Drawer title={<span className="row" style={{ gap: 8 }}>评分 · {fail.evaluator}
          <AskAI label="问这条评分"
            prompt={`这条链路的「${fail.evaluator}」评估是 ${scoreLabelText(fail.label)}（${fail.score?.toFixed(2) ?? '—'}），理由：${fail.reasoning ?? ''}。为什么没通过？怎么改？`}
            facts={{ chips: [`${fail.score?.toFixed(2) ?? '—'} 分`, fail.service ?? ''] }} />
        </span>} onClose={() => setFail(null)}>
          <div className="pad" style={{ paddingTop: 12 }}>
            <div className="row" style={{ gap: 8, marginBottom: 10 }}>
              <Pill state={isScorePassed(fail) ? 'ok' : 'bad'}>{scoreLabelText(fail.label)}</Pill>
              <span className="mono" style={{ fontSize: 12 }}>trace {fail.trace_id.slice(-16)}</span>
              <span className="spacer" />
              <b>{fail.score.toFixed(2)}</b>
            </div>
            <dl className="kv" style={{ padding: 0 }}>
              <dt>评估器</dt><dd>{fail.evaluator}</dd>
              <dt>得分</dt><dd>{fail.score.toFixed(2)} / 1.00</dd>
              <dt>理由</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{fail.reasoning || '—'}</dd>
            </dl>
          </div>
        </Drawer>
      )}

      {depsOf && (
        <PromptDepsDrawer name={depsOf.name} version={depsOf.version} onClose={() => setDepsOf(null)}
          onCreate={(n, v) => {
            // 「去创建」：跳回 Prompt 管理，用新建版本弹窗预填缺失的名称与版本
            setDepsOf(null);
            setTab('prompts');
            setFormErr('');
            setPf({ ...pf, name: n, version: v });
            setDlg('prompt');
          }} />
      )}

      {promptDetail && (() => {
        const p = prompts.find(x => x.name === promptDetail);
        const vers = sortVersionsDesc(((p?.versions ?? []) as APromptVersionRelease[]));
        const exportJson = () => {
          const doc = {
            name: promptDetail,
            versions: vers.map(v => ({
              version: v.version, body: v.body ?? '', model: v.model ?? '',
              tags: v.tags ?? [], commit_message: v.commit_message ?? '', config: v.config ?? undefined,
              labels: v.labels ?? [],
            })),
          };
          const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url; a.download = `${promptDetail.replace(/[^A-Za-z0-9_.-]+/g, '_')}.prompt.json`; a.click();
          URL.revokeObjectURL(url);
          toast(`已导出 ${promptDetail}（${vers.length} 个版本）`);
        };
        return (
          <Drawer width={760} title={<span className="row" style={{ gap: 8 }}><span>Prompt · {promptDetail}</span>{p && (vers.some(v => Number(v.created_ms ?? 0) > 0)
            ? (p.unused ? <Pill state="plain">暂无调用</Pill> : null)
            : <Pill state="warn">未注册</Pill>)}</span>} onClose={() => setPromptDetail('')}>
            <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="kpis" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))' }}>
                <Kpi label="调用" value={nf(Number(p?.count ?? 0))} foot="窗口内真实链路" />
                <Kpi label="错误" value={nf(Number(p?.errors ?? 0))} tone={p?.errors ? 'warn' : 'neutral'} />
                <Kpi label="成本" value={usd(Number(p?.cost_usd ?? 0))} foot="按价目表估算" />
                <Kpi label="版本数" value={String(vers.length)} foot="按版本降序" />
              </div>
              <div className="row" style={{ gap: 8 }}>
                <button className="btn" data-testid="prompt-export" onClick={exportJson}>导出 JSON</button>
                <span className="dim" style={{ fontSize: 11.5 }}>导出包含全部版本正文、发布标签、分类标签与提交说明，可再次导入</span>
              </div>
              {(() => {
                const cur = protectedLabels[promptDetail] ?? [];
                const allLabels = [...new Set(['production', 'latest', ...vers.flatMap(v => v.labels ?? [])])];
                return (
                  <div data-testid="prompt-protected" style={{ border: '1px solid var(--line)', borderRadius: 6, padding: '8px 10px' }}>
                    <div className="row" style={{ gap: 8, marginBottom: 4 }}>
                      <b style={{ fontSize: 12 }}>受保护的发布标签</b>
                      <span className="dim" style={{ fontSize: 11.5 }}>保护后不能把该标签移动到其它版本（需先在此解除）</span>
                    </div>
                    <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
                      {allLabels.map(l => (
                        <label key={l} className="row" style={{ gap: 5, fontSize: 12 }}>
                          <input type="checkbox" checked={cur.includes(l)} data-testid={`prompt-protect-${l}`}
                            onChange={async e => {
                              // 异步保存后 React 会把受控 checkbox 还原成保存前的值，
                              // 必须在 await 前捕获意图，否则提示会说反（保护成功却提示「已解除」）。
                              const on = e.target.checked;
                              const next = on ? [...new Set([...cur, l])] : cur.filter(x => x !== l);
                              try {
                                const r = await promptProtectedApi.save(promptDetail, next);
                                setProtectedLabels(r.labels ?? {});
                                toast(on ? `已保护 ${l}` : `已解除 ${l} 保护`);
                              } catch (err) { toast('保存失败：' + String((err as Error).message ?? err).replace(/^\d{3}\s*/, '')); }
                            }} />
                          <LabelChip label={l} />
                        </label>
                      ))}
                    </div>
                  </div>
                );
              })()}
              {vers.length === 0 ? <Empty main="这个 Prompt 只有使用记录，没有保存的正文" why="在链路详情把输入另存为版本，或点上方「导入 JSON」" /> : vers.map(v => (
                <div key={v.version} data-testid={`prompt-detail-ver-${v.version}`} style={{ border: '1px solid var(--line)', borderRadius: 8, padding: 10 }}>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
                    <Pill state="plain">{v.version}</Pill>
                    {(v.labels ?? []).map(l => <LabelChip key={l} label={l} />)}
                    {(v.tags ?? []).length > 0 && <span className="dim" style={{ fontSize: 11 }}>分类标签：{(v.tags ?? []).join('、')}</span>}
                    {v.model && <span className="dim mono" style={{ fontSize: 11 }}>模型：{v.model}</span>}
                    <span className="spacer" />
                    <button className="btn btn-ghost" style={{ height: 22 }} onClick={() => void copyText(v.body ?? '').then(ok => toast(ok ? '已复制正文' : '复制失败请手动选中'))}>复制正文</button>
                  </div>
                  {v.commit_message && <div className="dim" style={{ fontSize: 12, marginBottom: 4 }}>提交说明：{v.commit_message}</div>}
                  {v.config && Object.keys(v.config).length > 0 && <div className="dim mono" style={{ fontSize: 11, marginBottom: 4 }}>模型配置：{JSON.stringify(v.config)}</div>}
                  <pre className="mono" style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 11.5, lineHeight: 1.55, background: 'var(--surface-2)', border: '1px solid var(--line)', borderRadius: 4, padding: 8, maxHeight: 220, overflow: 'auto' }}>{v.body || '（无正文）'}</pre>
                </div>
              ))}
            </div>
          </Drawer>
        );
      })()}

      {pImport !== null && (
        <Modal title="导入 Prompt JSON" onClose={() => setPImport(null)} wide
          footer={<>
            <button className="btn" onClick={() => setPImport(null)}>取消</button>
            <button className="btn btn-primary" data-testid="prompt-import-submit" disabled={pImportBusy || !pImport.trim()}
              onClick={async () => {
                setPImportBusy(true); setPImportErr('');
                try {
                  let doc: { name?: string; versions?: { version?: string; body?: string; model?: string; tags?: string[]; commit_message?: string; labels?: string[] }[]; version?: string; body?: string };
                  try { doc = JSON.parse(pImport); }
                  catch { throw new Error('JSON 格式不合法，请检查括号、引号和逗号'); }
                  const name = String(doc.name ?? '').trim();
                  const versions = Array.isArray(doc.versions) ? doc.versions : (doc.version ? [{ version: doc.version, body: doc.body }] : []);
                  if (!name) throw new Error('JSON 缺少 name');
                  if (!versions.length) throw new Error('JSON 里没有 versions');
                  for (const v of versions) {
                    const ver = String(v.version ?? '').trim();
                    if (!ver) throw new Error('有版本缺少 version');
                    await agentApi.createPromptVersion({ name, version: ver, body: v.body ?? '', ...(v.model ? { model: v.model } : {}), ...(v.tags?.length ? { tags: v.tags } : {}), ...(v.commit_message ? { commit_message: v.commit_message } : {}) });
                    if (v.labels?.includes('production')) await agentApi.setPromptLabel(name, 'production', ver);
                  }
                  setPrompts((await agentApi.prompts()).prompts ?? []);
                  toast(`已导入 ${name}（${versions.length} 个版本）`);
                  setPImport(null);
                } catch (e) { setPImportErr(String((e as Error).message ?? e)); }
                finally { setPImportBusy(false); }
              }}>{pImportBusy ? '导入中…' : '导入'}</button>
          </>}>
          <div className="dim" style={{ fontSize: 12, marginBottom: 6 }}>
            粘贴「导出 JSON」的文件内容（{'{'}name, versions:[{'{'}version, body, tags, commit_message, labels{'}'}]{'}'}）；同名版本会新建/覆盖为最新版本。
          </div>
          <textarea className="input mono" data-testid="prompt-import-text" rows={10} value={pImport}
            style={{ width: '100%', fontSize: 11.5, lineHeight: 1.5 }} placeholder={'{"name":"refund-bot","versions":[{"version":"v2","body":"…"}]}'}
            onChange={e => setPImport(e.target.value)} />
          {pImportErr && <div className="field-error" role="alert" data-testid="prompt-import-err">{pImportErr}</div>}
        </Modal>
      )}

      {itemsDs && (
        <Drawer width={1060} title={`数据集条目 · ${itemsDs.name}`} onClose={() => setItemsDs(null)}>
          <div className="pad" style={{ paddingTop: 10 }}>
            <div className="row" style={{ gap: 8, marginBottom: 8 }}>
              <span className="dim" style={{ fontSize: 12 }}
                title="来源链路的条目回放真实输出；纯文本条目点「跑一次」产出输出并写回评分">
                {dsItems.length} 条 · 链路条目回放真实输出，文本条目可「跑一次」
              </span>
              <span className="spacer" />
              {/* D3：导出/导入用同一套三列 CSV，导入成功后重拉条目与数据集（样本数跟着变） */}
              <DatasetCsvButtons datasetId={itemsDs.id} datasetName={itemsDs.name}
                onImported={() => { void loadItems(itemsDs.id); void refreshDatasets(); }} />
              <button className="btn btn-ghost" onClick={() => void loadItems(itemsDs.id)}>刷新</button>
              <button className="btn btn-primary" onClick={() => { setAddErr(''); setAddTrace(''); setAddOpen(true); void loadRecent(); }}>
                + 从链路加入
              </button>
            </div>
            {dsItemsErr ? <ErrorState msg={dsItemsErr} onRetry={() => void loadItems(itemsDs.id)} />
              : dsItemsBusy && dsItems.length === 0 ? <SkeletonRows n={4} />
                : dsItems.length === 0 ? <Empty main="这个数据集还没有条目"
                  why="点上方「导入 CSV（标准格式）」或「+ 从链路加入」添加样本；实验按条目评估" />
                  : (
                    <Table<ADatasetItem> dense
                      rowTone={r => (r.status === 'archived' ? 'warn' : undefined)}
                      cols={[
                        { key: 'input', label: '输入', render: r => (
                          <span title={r.input}>{r.input.length > 80 ? r.input.slice(0, 80) + '…' : r.input}</span>
                        ) },
                        { key: 'expected', label: '期望输出', render: r => (r.expected
                          ? <span title={r.expected}>{r.expected.length > 40 ? r.expected.slice(0, 40) + '…' : r.expected}</span>
                          : <span className="dim">—</span>) },
                        { key: 'source', label: '来源', render: r => (r.source_trace_id
                          ? <Pill state="plain"><span title={r.source_trace_id}>链路 …{r.source_trace_id.slice(-8)}</span></Pill>
                          : <Pill state="warn">文本</Pill>) },
                        { key: 'version', label: '版本', render: r => <Pill state="plain">v{r.version ?? 1}</Pill> },
                        { key: 'history', label: '运行记录', render: r => (r.run_history?.length ? `${r.run_history.length} 次` : <span className="dim">—</span>) },
                        { key: 'status', label: '状态', render: r => (r.status === 'archived'
                          ? <Pill state="bad">已删除</Pill> : <Pill state="ok">启用</Pill>) },
                        { key: 'last', label: '最近耗时', render: r => (r.last_run_ms
                          ? `${nf(r.last_run_ms)} ms · ${usd(r.last_cost_usd ?? 0)}` : <span className="dim">未跑</span>) },
                      ]}
                      rows={dsItems}
                      rowActions={r => (
                        <span className="row" style={{ gap: 4 }}>
                          <button className="btn btn-ghost" style={{ height: 22 }}
                            onClick={() => { setEditItem(r); setEditForm({ input: r.input, expected: r.expected ?? '' }); }}>
                            编辑
                          </button>
                          <button className="btn btn-ghost" style={{ height: 22 }} disabled={r.status === 'archived'}
                            onClick={() => void archiveItem(r)}>
                            删除
                          </button>
                          <button className="btn btn-ghost" style={{ height: 22 }} data-testid="ds-item-history"
                            onClick={() => setHistItem(r)}>
                            历史{(r.run_history?.length ?? 0) > 0 ? ` ${r.run_history!.length}` : ''}
                          </button>
                          <button className="btn btn-ghost" style={{ height: 22 }} disabled={!!r.source_trace_id || r.status === 'archived'}
                            title={r.status === 'archived' ? '已删除的条目不能再跑' : r.source_trace_id ? '来自链路的条目直接回放评估，无需跑模型' : '用 input 跑一次模型，再用输出回放评估器'}
                            onClick={() => void runItem(r)}>
                            跑一次
                          </button>
                        </span>
                      )} />
                  )}
          </div>
        </Drawer>
      )}

      {histItem && (
        <Modal title={`运行历史 · v${histItem.version ?? 1}`} onClose={() => setHistItem(null)} wide
          footer={<button className="btn" onClick={() => setHistItem(null)}>关闭</button>}>
          <div className="dim" style={{ fontSize: 11.5, marginBottom: 6 }}>输入：{histItem.input.slice(0, 140)}{histItem.input.length > 140 ? '…' : ''}</div>
          {!(histItem.run_history?.length) ? <Empty main="还没有运行记录" why="纯文本条目点「跑一次」后会在这里留下模型输出 / 耗时 / 成本（最多 20 条）" /> : (
            <div className="stack" style={{ gap: 8 }}>
              {histItem.run_history!.map((run, i) => (
                <div key={run.ts_ms + '-' + i} style={{ border: '1px solid var(--line)', borderRadius: 6, padding: 8 }}>
                  <div className="row" style={{ gap: 8, marginBottom: 4, flexWrap: 'wrap' }}>
                    <Pill state="plain">#{histItem.run_history!.length - i}</Pill>
                    <span className="dim" style={{ fontSize: 11.5 }}>{new Date(run.ts_ms).toLocaleString('zh-CN', { hour12: false })}</span>
                    {run.model && <span className="mono dim" style={{ fontSize: 11 }}>{run.model}</span>}
                    <span className="dim" style={{ fontSize: 11 }}>{run.latency_ms != null ? `${run.latency_ms}ms` : '—'} · {usd(run.cost_usd ?? 0)}</span>
                  </div>
                  <pre className="mono" style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 11.5, maxHeight: 140, overflow: 'auto', color: run.output ? undefined : 'var(--t3)' }}>{run.output || '（无输出）'}</pre>
                </div>
              ))}
            </div>
          )}
        </Modal>
      )}

      {editItem && itemsDs && (
        <Modal title="编辑条目" onClose={() => setEditItem(null)} footer={<>
          <button className="btn" onClick={() => setEditItem(null)}>取消</button>
          <button className="btn btn-primary" disabled={!editForm.input.trim()} onClick={() => void saveItem()}>保存</button>
        </>}>
          <Field label="输入" hint="必填">
            <textarea className="input mono" style={{ minHeight: 100 }} value={editForm.input}
              onChange={e => setEditForm({ ...editForm, input: e.target.value })} />
          </Field>
          <Field label="期望输出" hint="可留空；规则评估器不看这一列">
            <textarea className="input mono" style={{ minHeight: 80 }} value={editForm.expected}
              onChange={e => setEditForm({ ...editForm, expected: e.target.value })} />
          </Field>
          {editItem.last_output && (
            <div className="dim" style={{ fontSize: 11.5 }}>
              最近一次模型输出：{editItem.last_output.slice(0, 120)}{editItem.last_output.length > 120 ? '…' : ''}
            </div>
          )}
        </Modal>
      )}

      {addOpen && itemsDs && (
        <Modal title={`从链路加入 · ${itemsDs.name}`} onClose={() => setAddOpen(false)} footer={<>
          <button className="btn" onClick={() => setAddOpen(false)}>取消</button>
          <button className="btn btn-primary" onClick={() => void addFromTrace()}>加入</button>
        </>}>
          <Field label="链路 ID" hint="输入与期望输出会自动从这条链路读取，无需手抄">
            <Input mono value={addTrace} onChange={setAddTrace} placeholder="4bf92f3577b34da6a3ce929d0e0e4736" />
          </Field>
          <Field label={`当前窗口最近 ${recent.length} 条链路`} hint="点一条即填入">
            <div style={{ display: 'grid', gap: 4 }}>
              {recent.length === 0 && <span className="dim" style={{ fontSize: 12 }}>窗口内没有链路（先切大一点的时间窗）</span>}
              {recent.map(t => (
                <button key={t.trace_id} className="btn btn-ghost" style={{ justifyContent: 'flex-start', height: 26 }}
                  onClick={() => setAddTrace(t.trace_id)}>
                  <span className="mono" style={{ fontSize: 11.5 }}>{t.trace_id.slice(0, 16)}</span>
                  <span className="dim" style={{ fontSize: 11.5, marginLeft: 8 }}>{t.service || '—'}</span>
                  <span className="dim" style={{ fontSize: 11.5, marginLeft: 8, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {(t.preview_in ? decodeDisplayText(t.preview_in) : '').slice(0, 40)}
                  </span>
                </button>
              ))}
            </div>
          </Field>
          {addErr && <div className="field-error" role="alert">{addErr}</div>}
        </Modal>
      )}

      {imp && (
        <Modal title={`快速导入 CSV · ${imp.name}`} onClose={() => setImp(null)} footer={<>
          <button className="btn" onClick={() => setImp(null)}>关闭</button>
          <button className="btn btn-primary" disabled={impBusy || !impCsv.trim()} onClick={importCsv}>{impBusy ? '导入中…' : '导入'}</button>
        </>}>
          <Field label="CSV 内容" hint="首行表头；也可从文件读取">
            <textarea className="input mono" style={{ minHeight: 140 }} value={impCsv} onChange={e => setImpCsv(e.target.value)}
              placeholder={'input,expected\n你好,您好'} />
          </Field>
          <Field label="从文件读取">
            <input className="input" type="file" accept=".csv,text/csv,text/plain"
              onChange={async e => {
                const f = e.target.files?.[0];
                if (!f) return;
                try { setImpCsv(await f.text()); setImpErr(''); } catch (err) { setImpErr('读取文件失败：' + String(err)); }
              }} />
          </Field>
          {impRes && (
            <div style={{ fontSize: 12, marginTop: 4 }}>
              <div>已导入 <b>{impRes.imported}</b> 条{impRes.skipped ? `，跳过 ${impRes.skipped} 条` : ''}</div>
              {impRes.errors.length > 0 && (
                <div style={{ color: 'var(--bad)', maxHeight: 120, overflow: 'auto', marginTop: 4 }}>
                  {impRes.errors.slice(0, 20).map((x, i) => <div key={i}>· {x}</div>)}
                </div>
              )}
            </div>
          )}
          {impErr && <div className="field-error" role="alert">{impErr}</div>}
        </Modal>
      )}

      {dlg === 'exp' && (
        <Modal title="新建离线实验" onClose={() => setDlg('')} footer={<>
          <button className="btn" onClick={() => setDlg('')}>取消</button>
          <button className="btn btn-primary" onClick={async () => {
            if (!ef.dataset) { setFormErr('请选择数据集'); return; }
            try {
              const res = await fetch('/api/v1/experiments', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                // 版本没选就不发 prompt_name：半绑定的实验在列表里只会显示「未绑定」，不能让人
                // 以为绑上了。两者要么一起给，要么都不给。
                body: JSON.stringify({ name: ef.name || undefined, dataset_id: ef.dataset, prompt_name: ef.version ? ef.prompt : undefined, prompt_version: ef.version || undefined, model: ef.model || undefined }) });
              if (!res.ok) throw new Error(await res.text());
              toast('实验已创建');
              setExps((await agentApi.experiments()).experiments ?? []);
              setDlg('');
            } catch (e) { setFormErr(String(e)); }
          }}>创建</button>
        </>}>
          <Field label="实验名称" hint="可留空"><Input value={ef.name} onChange={v => setEf({ ...ef, name: v })} placeholder="回归 · v2 prompt" /></Field>
          <Field label="数据集">
            <Select value={ef.dataset} onChange={v => setEf({ ...ef, dataset: v })}
              options={[['', '请选择'], ...datasets.map(d => [d.id, `${d.name || d.id} (${d.size ?? 0} 样本)`] as [string, string])]} />
          </Field>
          <div className="grid2">
            {/* D1：名称/版本都是下拉（不再是手敲的自由文本）：绑到一个不存在的版本等于假装绑了。*/}
            <Field label="Prompt 名称" hint="可留空 = 未绑定">
              <select className="input" data-testid="exp-create-prompt-name" value={ef.prompt}
                onChange={e => {
                  const name = e.target.value;
                  // 换名称时把版本清掉：上一个 prompt 的 v2 不属于这个 prompt
                  setEf({ ...ef, prompt: name, version: '' });
                }}>
                <option value="">未绑定</option>
                {promptNames.map(n => <option key={n} value={n}>{n}</option>)}
              </select>
            </Field>
            <Field label="Prompt 版本" hint={ef.prompt ? '不选 = 未绑定' : '先选名称'}> 
              <select className="input" data-testid="exp-create-prompt-version" value={ef.version} disabled={!ef.prompt}
                onChange={e => setEf({ ...ef, version: e.target.value })}>
                <option value="">未绑定</option>
                {promptVersions(ef.prompt).map(v => <option key={v} value={v}>{v}</option>)}
              </select>
            </Field>
          </div>
          <div className="dim" style={{ fontSize: 11.5, marginBottom: 8 }}>
            只选名称不选版本算「未绑定」：不会自动挑最新版——那等于替你做了一次你没做的选择
          </div>
          <Field label="模型" hint="可留空=沿用线上"><Input value={ef.model} onChange={v => setEf({ ...ef, model: v })} placeholder="gpt-4o" /></Field>
          {formErr && <div className="field-error" role="alert">{formErr}</div>}
        </Modal>
      )}

      {dlg === 'prompt' && (
        <Modal title="新建 Prompt 版本" onClose={() => setDlg('')} footer={<>
          <button className="btn" onClick={() => setDlg('')}>取消</button>
          <button className="btn btn-primary" onClick={async () => {
            if (!pf.name.trim() || !pf.version.trim()) { setFormErr('名称与版本必填'); return; }
            // 温度和最大 Token 可空；填了就必须是数字，否则宁可不发
            const num = (s: string) => (s.trim() === '' ? undefined : Number(s));
            const temp = num(pf.temperature), maxTok = num(pf.max_tokens);
            if ((temp !== undefined && !Number.isFinite(temp)) || (maxTok !== undefined && !Number.isFinite(maxTok))) {
              setFormErr('温度和最大 Token 必须填写数字'); return;
            }
            const tags = pf.tags.split(',').map(t => t.trim()).filter(Boolean);
            const body: APromptSaveBody = {
              name: pf.name.trim(), version: pf.version.trim(), body: pf.body,
              // 空 tags 不传：后端把「没传」当成保留旧值（同名版本重存时不误清空）
              tags: tags.length ? tags : undefined,
              commit_message: pf.commit_message.trim() || undefined,
              config: (temp === undefined && maxTok === undefined) ? undefined
                : { ...(temp === undefined ? {} : { temperature: temp }), ...(maxTok === undefined ? {} : { max_tokens: maxTok }) },
            };
            try {
              await agentApi.createPromptVersion(body);
              toast('已创建 ' + pf.name + ' ' + pf.version);
              setPrompts((await agentApi.prompts()).prompts ?? []);
              setDlg('');
            } catch (e) { setFormErr(String(e)); }
          }}>创建</button>
        </>}>
          <div className="grid2">
            <Field label="名称"><Input value={pf.name} onChange={v => setPf({ ...pf, name: v })} placeholder="support-billing" /></Field>
            <Field label="版本"><Input value={pf.version} onChange={v => setPf({ ...pf, version: v })} placeholder="v1" /></Field>
          </div>
          <Field label="模板内容" hint="支持 {{变量}}">
            <textarea className="input mono" value={pf.body} onChange={e => setPf({ ...pf, body: e.target.value })} placeholder="你是客服助手，请基于以下上下文回答：{{context}}" />
          </Field>
          <Field label="提交说明" hint="这次改了什么（可留空）">
            <Input value={pf.commit_message} onChange={v => setPf({ ...pf, commit_message: v })} placeholder="收紧退款话术，去掉歧义表述" />
          </Field>
          <Field label="标签" hint="多个标签用逗号分隔（可留空）">
            <Input value={pf.tags} onChange={v => setPf({ ...pf, tags: v })} placeholder="退款, 客服" />
          </Field>
          <div className="grid2">
            <Field label="温度" hint="可空，0–2"><Input value={pf.temperature} onChange={v => setPf({ ...pf, temperature: v })} placeholder="0.2" mono /></Field>
            <Field label="最大 Token" hint="可空"><Input value={pf.max_tokens} onChange={v => setPf({ ...pf, max_tokens: v })} placeholder="512" mono /></Field>
          </div>
          {formErr && <div className="field-error" role="alert">{formErr}</div>}
        </Modal>
      )}

      {dlg === 'dataset' && (
        <Modal title="新建数据集" onClose={() => setDlg('')} footer={<>
          <button className="btn" onClick={() => setDlg('')}>取消</button>
          <button className="btn btn-primary" onClick={async () => {
            if (!df.name.trim()) { setFormErr('名称必填'); return; }
            try {
              await agentApi.createDataset(df.name.trim(), { fromMs: Date.now() - winMs(win), toMs: Date.now(), limit: 50, query: df.query });
              toast('已按 ' + win + ' 窗口采样');
              setDatasets((await agentApi.datasets()).datasets ?? []);
              setDlg('');
            } catch (e) { setFormErr(String(e)); }
          }}>按 {win} 采样</button>
        </>}>
          <Field label="名称"><Input value={df.name} onChange={v => setDf({ ...df, name: v })} placeholder="support-golden" /></Field>
          <Field label="过滤查询" hint="可留空=全部"><Input value={df.query} onChange={v => setDf({ ...df, query: v })} placeholder="status:error" mono /></Field>
          <div className="dim" style={{ fontSize: 12 }}>将按当前时间窗（{win}）采样最多 50 条链路。</div>
          {formErr && <div className="field-error" role="alert">{formErr}</div>}
        </Modal>
      )}
      <div style={{ padding: '0 16px 12px' }}>
        <NextSteps items={tab === 'evals' ? [
          ['看评分记录（含理由）', () => setTab('scores')],
          ['回 LLM 链路看调用', () => nav('/llm/traces')],
          ['按 Prompt 版本对比', () => setTab('prompts')],
        ] : tab === 'scores' ? [
          ['看评分分析', () => nav('/score-analytics')],
          ['回 LLM 链路看调用', () => nav('/llm/traces')],
          ['看评估器配置', () => setTab('evals')],
        ] : mergedTab ? [
          ['跑一次 Playground 试玩 Prompt', () => nav('/llm/playground')],
          ['回 LLM 链路看调用', () => nav('/llm/traces')],
        ] : [
          ['看评分记录', () => setTab('scores')],
          ['回 LLM 链路', () => nav('/llm/traces')],
        ]} />
      </div>
    </PageWrap>
  );
}
