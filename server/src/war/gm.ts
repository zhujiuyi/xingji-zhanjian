import type { M6GmModule } from '../tools/gmM6';

/**
 * 外交与战争模块的 GM 子命令（任务 9、19 按需实现；M6 任务 1 只留空壳）。认领前缀 war-、peace-、amnesty-、corpwar-、conscript-，由 tools/gmM6.ts 分派；
 * 任务 12 的跨模块命令在 tools/gmWar.ts 里精确认领，这里不要重复定义同名命令。
 */
export const gm: M6GmModule = {
  name: '外交与战争',
  commands: [],
  prefixes: ['war-', 'peace-', 'amnesty-', 'corpwar-', 'conscript-'],
  usage: [],
  run: async () => false,
};
