export const settingsConfig = {
  defaultProvider: { type: 'string', scope: 'module', default: '', apply: 'next-task', description: '新会话默认提供方，留空时仅在恰有一个可用提供方时自动选择' },
  channelToolMode: { type: 'string', scope: 'module', default: 'none', apply: 'next-task', choices: ['none', 'selected', 'all'], description: '新渠道会话默认启用的工具范围' },
  channelTools: { type: 'string', scope: 'module', default: '', apply: 'next-task', description: '指定渠道工具，每项为 module.tool，用逗号或换行分隔' },
} as const;
