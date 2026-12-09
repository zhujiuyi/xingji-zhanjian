import type { M6GmModule } from '../tools/gmM6';

/**
 * 星球攻占模块的 GM 子命令（任务 7 按需实现；M6 任务 1 只留空壳）。认领前缀 siege-、capture-、shield-、guard-，由 tools/gmM6.ts 分派；
 * 任务 12 的跨模块命令在 tools/gmWar.ts 里精确认领，这里不要重复定义同名命令。
 */
export const gm: M6GmModule = {
  name: '星球攻占',
  commands: [],
  prefixes: ['siege-', 'capture-', 'shield-', 'guard-'],
  usage: [],
  run: async () => false,
};
