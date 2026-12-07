// 服务详情的 tab 条：ui.tsx 的 TabRow 不对外暴露每个 tab 的 data-testid，而服务页的
// 验收测试要能按 svc-tab-external / svc-tab-db 点名点按。这里保持与 TabRow 完全一样的
// DOM（.tabs > button.tab）与样式，只多挂一个 data-testid，避免为了测试改公共组件。
export function ServiceTabs({ tabs, value, onChange }: {
  tabs: [string, string][];
  value: string;
  onChange: (key: string) => void;
}) {
  return (
    <div className="tabs">
      {tabs.map(([key, label]) => (
        <button key={key} data-testid={`svc-tab-${key}`} className={'tab' + (key === value ? ' on' : '')}
          onClick={() => onChange(key)}>
          {label}
        </button>
      ))}
    </div>
  );
}
