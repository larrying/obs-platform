// 静默、通知升级、值班与历史回放都由公司内部告警平台负责，Obs 这边不提供入口。
// 说明条本身不可交互，右端只留一个去内部平台的出口。
//
// 出口地址为什么是 /platform/access：目前没有任何接口返回「内部告警平台」的 UI 地址
// （/api/v1/webhook 的 base_url 是 Obs 自己的深链前缀，用来把告警链接回填进 webhook 负载，
// 不是平台地址），所以暂时落到平台接入配置页，并在 title 里写明这是占位。
// 等平台地址有配置来源（接口字段或环境变量）后，把下面的常量换成真实地址 / 外部链接即可。
import { useNavigate } from 'react-router-dom';

const PLATFORM_HREF_PLACEHOLDER = '/platform/access';

export function DelegatedNotice() {
  const nav = useNavigate();
  return (
    <div
      data-testid="alerts-delegated"
      style={{
        display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
        margin: '8px 12px 0', padding: '7px 10px',
        border: '1px dashed var(--line-2)', borderRadius: 'var(--r)', background: 'var(--bg2)', fontSize: 12,
      }}>
      <span style={{ color: 'var(--t2)' }}>静默、通知升级与历史回放由内部告警平台管理</span>
      <span className="dim" style={{ fontSize: 11.5 }}>
        本平台只做规则命中 → 单条 webhook 事件，不在这里新建静默、也不重放历史
      </span>
      <span className="spacer" />
      <button className="btn btn-ghost"
        title="占位：还没有配置内部告警平台的访问地址（webhook.base_url 是 Obs 自己的深链前缀），先跳到接入配置页；配置好后这里直接打开平台"
        onClick={() => nav(PLATFORM_HREF_PLACEHOLDER)}>
        打开告警平台
      </button>
    </div>
  );
}
