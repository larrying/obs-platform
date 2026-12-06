// 健康环：SigNoz 服务列表里的那个状态圆点，我们做成「环」以便和 AI 区的实心点区分。
// 颜色只有 health.ts 一个来源，data-health 是给回归测试读的（色与错误率必须一致）。
import { SERVICE_HEALTH_LABEL, serviceHealthColor, type ServiceHealth } from './health';

export function HealthRing({ health, title }: { health: ServiceHealth; title: string }) {
  return (
    <span className="row" style={{ gap: 6 }} data-testid="service-health" data-health={health} title={title}>
      <i
        aria-hidden
        style={{
          width: 10, height: 10, borderRadius: '50%', display: 'inline-block',
          border: `2px solid ${serviceHealthColor(health)}`, background: 'transparent',
        }}
      />
      <span className="dim" style={{ fontSize: 11.5 }}>{SERVICE_HEALTH_LABEL[health]}</span>
    </span>
  );
}
