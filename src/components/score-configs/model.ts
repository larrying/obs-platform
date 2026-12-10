// 评分维度的纯函数层：草稿 ↔ 文档、类型文案、列表摘要、提交前的本地校验。
//
// 校验的真源在后端（server/internal/scorecfg.Normalize）：重名、范围、选项数量这些
// 语义规则只在那里写一份，400 的中文原因原样展示。这里只拦「输入框里根本不是数字」、
// 「名字空着」这类本地一眼能看出来的问题，免得为了一个空名字多跑一次请求。
import type { ScoreConfig, ScoreKind } from './api';

/** 类型的中文名（列表与对话框共用一份，避免两处文案漂移）。 */
export const KIND_LABEL: Record<ScoreKind, string> = {
  numeric: '数值',
  categorical: '分类',
  boolean: '布尔',
};

/** 类型下拉：顺序与后端 scorecfg.KindNames 一致。 */
export const KIND_OPTIONS: [ScoreKind, string][] = [
  ['numeric', '数值（区间打分，如 0 ~ 1）'],
  ['categorical', '分类（一组互斥标签）'],
  ['boolean', '布尔（是 / 否）'],
];

/** 与 server/internal/scorecfg.MaxNameChars 一致：超了后端会 400，先在输入处提示。 */
const MAX_NAME_CHARS = 64;

/**
 * 编辑中的一份草稿。数值与选项都用字符串装（输入框里的原样内容），
 * 提交时才转换，这样「留空」和「填 0」不会被混为一谈。
 */
export interface ScoreConfigDraft {
  name: string;
  kind: ScoreKind;
  min: string;
  max: string;
  /** 一行一个选项：分类维度的输入方式 */
  categories: string;
  description: string;
  archived: boolean;
  /** 0 = 新建；编辑时原样带回，保存时不丢 */
  created_ms: number;
}

export function draftOf(c?: ScoreConfig): ScoreConfigDraft {
  // 先取出来再判空：留空与填 0 必须能区分（数字 0 是合法的 min）。
  const min = c?.min;
  const max = c?.max;
  return {
    name: c?.name ?? '',
    kind: c?.kind ?? 'numeric',
    min: min === undefined ? '' : String(min),
    max: max === undefined ? '' : String(max),
    categories: (c?.categories ?? []).join('\n'),
    description: c?.description ?? '',
    archived: c?.archived ?? false,
    created_ms: c?.created_ms ?? 0,
  };
}

/** 草稿 → 提交给后端的文档。不属于当前 kind 的字段不发送。 */
export function configOf(d: ScoreConfigDraft): ScoreConfig {
  const cfg: ScoreConfig = { name: d.name.trim(), kind: d.kind };
  const description = d.description.trim();
  if (description) cfg.description = description;
  if (d.archived) cfg.archived = true;
  if (d.created_ms > 0) cfg.created_ms = d.created_ms;
  if (d.kind === 'numeric') {
    const min = d.min.trim();
    const max = d.max.trim();
    // 两侧都留空就什么都不发（后端归一成 0 ~ 1）；只填一侧时按输入框标签上写的默认值
    // 补齐另一侧 —— 否则「最小值 0.2 + 最大值留空」会被后端当成 0.2 ~ 0 而报范围反了。
    if (min !== '' || max !== '') {
      cfg.min = min === '' ? 0 : Number(min);
      cfg.max = max === '' ? 1 : Number(max);
    }
  }
  if (d.kind === 'categorical') {
    const options = splitOptions(d.categories);
    if (options.length > 0) cfg.categories = options;
  }
  return cfg;
}

export function kindLabel(kind: ScoreKind): string {
  return KIND_LABEL[kind];
}

/** 列表里「范围 / 选项」那一列：一行说清这个维度怎么打分。 */
export function summaryOf(c: ScoreConfig): string {
  switch (c.kind) {
    case 'numeric':
      return `${c.min ?? 0} ~ ${c.max ?? 1}`;
    case 'categorical':
      return (c.categories ?? []).join(' / ') || '—';
    case 'boolean':
      return '是 / 否';
    default:
      return '—';
  }
}

function splitOptions(text: string): string[] {
  return text.split('\n').map(s => s.trim()).filter(s => s !== '');
}

function numberProblem(label: string, raw: string): string {
  if (raw.trim() === '') return '';
  if (!Number.isFinite(Number(raw))) return `${label}必须是数字`;
  return '';
}

/**
 * 提交前的本地校验。只覆盖输入格式与「显式填了 0 ~ 0」这种会被后端默认值吃掉的情况；
 * 重名 / 选项数量 / 名称长度上限等语义规则仍由后端裁决。
 */
export function draftProblem(d: ScoreConfigDraft): string {
  const name = d.name.trim();
  if (!name) return '维度名称不能为空';
  if ([...name].length > MAX_NAME_CHARS) return `维度名称最多 ${MAX_NAME_CHARS} 个字符`;
  if (d.kind !== 'numeric') return '';
  const loBad = numberProblem('最小值', d.min);
  if (loBad) return loBad;
  const hiBad = numberProblem('最大值', d.max);
  if (hiBad) return hiBad;
  if (d.min.trim() !== '' && d.max.trim() !== '') {
    const lo = Number(d.min);
    const hi = Number(d.max);
    if (!(lo < hi)) return '数值维度的最小值必须小于最大值';
  }
  return '';
}
