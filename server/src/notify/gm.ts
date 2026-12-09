import type { M6GmModule } from '../tools/gmM6';
import { notificationStats } from './notifyRepo';

/**
 * 通知模块的 GM 子命令（任务 10）。认领前缀 notify-，由 tools/gmM6.ts 分派；
 * 任务 12 的 notify-test（跨模块）在 tools/gmWar.ts 里精确认领，这里不要重复定义同名命令。
 * - notify-status：站内通知统计（总数、未读、涉及角色数）。邮件和浏览器推送已去掉（2026-12-09 用户拍板）。
 */
export const gm: M6GmModule = {
  name: '离线通知',
  commands: [],
  prefixes: ['notify-'],
  usage: ['  notify-status                      站内通知统计（总数、未读、涉及角色数）'],
  run: async (cmd, _args, ctx) => {
    if (cmd !== 'notify-status') return false;
    const st = await notificationStats(ctx.db);
    ctx.out(`站内通知：共 ${st.total} 条，未读 ${st.unread} 条，涉及 ${st.characters} 名角色`);
    return true;
  },
};
