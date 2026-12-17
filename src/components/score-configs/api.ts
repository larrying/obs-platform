// 评分维度（Score Config）的接口层：GET / POST /api/v1/score-configs。
//
// 保存是整份替换（POST 提交的就是页面看到的全量 configs），所以这里没有
// 单条增删改的调用：新建 / 编辑 / 归档 / 删除都落成「改完整份再提交」。
// apiFetch 会自动带上环境与业务命名空间（?env=&namespace=），页面不自己拼 query。
import { apiFetch } from '@obs/data';

/** 三种打分方式：数值（连续分）/ 分类（互斥标签）/ 布尔（是 / 否）。 */
export type ScoreKind = 'numeric' | 'categorical' | 'boolean';

/** 一个评分维度。字段按 kind 生效（numeric 用 min/max，categorical 用 categories）。 */
export interface ScoreConfig {
  name: string;
  kind: ScoreKind;
  min?: number;
  max?: number;
  categories?: string[];
  description?: string;
  archived?: boolean;
  created_ms?: number;
}

interface ScoreConfigsResponse {
  configs?: ScoreConfig[];
}

/** 没配过时后端回空数组（不是 404）：页面渲染空列表，不把「还没配」当故障。 */
export async function fetchScoreConfigs(): Promise<ScoreConfig[]> {
  const res = await apiFetch<ScoreConfigsResponse>('/api/v1/score-configs');
  return Array.isArray(res.configs) ? res.configs : [];
}

/** 返回后端归一后的整份文档（范围补全、选项去空、按 kind 收敛字段），界面以后端为准。 */
export async function saveScoreConfigs(configs: ScoreConfig[]): Promise<ScoreConfig[]> {
  const res = await apiFetch<ScoreConfigsResponse>('/api/v1/score-configs', {
    method: 'POST',
    body: { configs },
  });
  return Array.isArray(res.configs) ? res.configs : [];
}
