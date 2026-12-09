import type { M6GmModule } from './gmM6';

/**
 * M6 任务 12：跨模块的 GM 命令与测试辅助入口（gm nation-found 跳过 72 小时、war-ready 跳过成立时长和准备期、capture-finish、shield-down、
 * supply-set、notify-test、clock-advance）。在 commands 里精确认领命令名（优先于各模块的前缀），实现调各模块的服务接口。
 * M6 任务 1 只留空壳。
 */
export const gm: M6GmModule = {
  name: 'M6 战争（跨模块）',
  commands: [],
  prefixes: [],
  usage: [],
  run: async () => false,
};
