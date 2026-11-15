// Single navigation tree + role-based defaults.
// Roles are NOT a UI mode: they only pick the landing page / default time
// window on first visit. The menu is identical for everyone.

export const NAV_GROUPS = [
  {
    title: '观测',
    items: [['overview', '概览'], ['traces', '链路'], ['sessions', '会话'], ['patterns', '话题']],
  },
  {
    title: '排查',
    items: [['problems', '问题'], ['alerts', '告警'], ['topology', '拓扑']],
  },
  {
    title: '质量',
    items: [['evals', '评估'], ['experiments', '实验'], ['prompts', 'Prompt']],
  },
  {
    title: '平台',
    items: [['platform', '平台概览'], ['pipeline', '管道'], ['catalog', '目录'],
      ['storage', '存储'], ['cost', '成本'], ['audit', '审计']],
  },
];

export const ROUTE_TITLES = {
  overview: '概览', platform: '平台概览', traces: '链路', trace: '链路详情',
  sessions: '会话', session: '会话详情', patterns: '话题', problems: '问题', problem: '问题详情', compare: '问题对比', alerts: '告警',
  topology: '拓扑', evals: '评估', experiments: '实验', prompts: 'Prompt',
  pipeline: '接入管道', catalog: '资产目录', storage: '存储治理',
  cost: '成本', audit: '审计',
};

// Role → landing page / default time window. Applied once (first visit or
// after clearing preferences), never as a mode switch.
export const ROLE_DEFAULTS = {
  dev: { landing: 'traces', from: '1h' },
  ops: { landing: 'overview', from: '3h' },
  platform: { landing: 'platform', from: '24h' },
  admin: { landing: 'overview', from: '3h' },
};

export const ALL_ROUTES = NAV_GROUPS.flatMap(g => g.items.map(([k]) => k));
