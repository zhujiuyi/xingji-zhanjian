import type { M6GmModule } from '../tools/gmM6';
import { readNotifyEnv } from './channels';
import { outboxStats } from './notifyRepo';

/**
 * 离线通知模块的 GM 子命令（任务 10）。认领前缀 notify-，由 tools/gmM6.ts 分派；
 * 任务 12 的 notify-test（跨模块）在 tools/gmWar.ts 里精确认领，这里不要重复定义同名命令。
 * - notify-status：各渠道是否已配置（只看环境变量是否存在，不打印值）、发件箱各状态条数。
 */
export const gm: M6GmModule = {
  name: '离线通知',
  commands: [],
  prefixes: ['notify-'],
  usage: ['  notify-status                      渠道配置（SMTP、VAPID、PUBLIC_BASE_URL 是否设置）与发件箱统计'],
  run: async (cmd, _args, ctx) => {
    if (cmd !== 'notify-status') return false;
    const env = readNotifyEnv();
    const yes = (v: unknown) => (v ? '已设置' : '未设置');
    ctx.out(`邮件（SMTP_URL）：${yes(env.smtpUrl)}；发件人（SMTP_FROM）：${yes(env.smtpFrom)}`);
    ctx.out(`浏览器推送（VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY）：${yes(env.vapidPublicKey)} / ${yes(env.vapidPrivateKey)}；VAPID_SUBJECT：${yes(env.vapidSubject)}`);
    ctx.out(`链接（PUBLIC_BASE_URL）：${env.publicBaseUrl ?? '未设置'}`);
    const st = await outboxStats(ctx.db);
    ctx.out(`发件箱：待发 ${st.pending ?? 0}、已发 ${st.sent ?? 0}、失败 ${st.failed ?? 0}、丢弃 ${st.dropped ?? 0}`);
    return true;
  },
};
