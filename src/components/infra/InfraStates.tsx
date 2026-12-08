// 基础设施页四态：骨架 / 错态 / 未配置态 / 空态（正常态由 InfraTable 负责）。
//
// R7 起四种状态都由 src/ui.tsx 的同一组组件（SkeletonRows / FailureLine / EmptyBlock）渲染，
// 几何因此与日志/指标/容器/链路页完全一致：骨架是表头 32 + 行 28，错态是 ≤56px 横条
// （503 = 数据源未配置，黄条单行 40），空态是 24px 留白 + 一个 28px 主行动。
//
// 两个状态块仍挂 .empty（状态块语义）：外部走查按 `.empty button` 找「这一页有可操作内容」，
// 而 .empty 的 40px 留白与居中由 ui.tsx 的行内样式覆盖。
import { EmptyBlock, FailureLine, SkeletonRows } from '../../ui';
import { INFRA_PATH, type InfraKind } from './infraApi';
import type { ApiFailure } from './useInfra';

/** 表格行高（与真实行一致：表头 32 + 行 28），加载完成时布局不跳。 */
const INFRA_ROW_H = 28;

/** 错态第 1 行的主体：一眼看出是哪一页在失败。 */
const SUBJECT: Record<InfraKind, string> = { host: '主机列表查询', db: '数据库列表查询', middleware: '中间件列表查询' };

/** 骨架：表头 32 + n 行 28。 */
export function InfraSkeleton({ rows = 8 }: { rows?: number }) {
  return <SkeletonRows n={rows} head rowH={INFRA_ROW_H} testId="infra-skeleton" />;
}

/**
 * 错态：503 = 「数据源未配置：OBS_PROM_URL」（部署配置问题，黄条单行 40），
 * 其余状态码 = 红条两行 56。两种情况都只给「重试」，不给任何伪造的空表。
 */
export function InfraError({ failure, kind, onRetry }: { failure: ApiFailure; kind: InfraKind; onRetry: () => void }) {
  return (
    <FailureLine
      failure={failure}
      subject={SUBJECT[kind]}
      endpoint={`/api/v1/infra/${INFRA_PATH[kind]}`}
      onRetry={onRetry}
      testId="infra-error"
    />
  );
}

/** 空态：一句解释 + 一个主行动（只留一个动作，避免选择困难；不套大卡片）。 */
export function InfraEmpty({
  title,
  desc,
  actionLabel,
  onAction,
}: {
  title: string;
  desc: string;
  actionLabel: string;
  onAction: () => void;
}) {
  return (
    <EmptyBlock
      title={title}
      desc={desc}
      action={
        <button type="button" className="sg-btn primary" onClick={onAction}>
          {actionLabel}
        </button>
      }
      testId="infra-empty"
    />
  );
}
