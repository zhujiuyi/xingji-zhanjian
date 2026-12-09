import { createTransport } from 'nodemailer';
import { getVapidHeaders, sendNotification, WebPushError } from 'web-push';
import type { NotifyLevel } from '@xj/shared/notify/types';
import { clip } from './rules';

/**
 * 通知渠道适配器（《宇宙结构与社交设计》12.2：站内、邮件、浏览器推送；以后接聊天软件只需新增适配器）。
 * 凭据只从环境变量读（拍板 4），不进配置表和数据库；没配置的渠道自动停用，设置页显示“服务器未配置”。
 *
 * 环境变量：
 * - `SMTP_URL`：SMTP 连接串（nodemailer 格式，如 `smtps://用户名:密码@smtp.example.com:465`）。不设 = 邮件渠道停用。
 * - `SMTP_FROM`：发件人（可选，缺省取 SMTP_URL 里的用户名，用户名不是邮箱时为 `noreply@<SMTP 主机>`）。
 * - `VAPID_PUBLIC_KEY`、`VAPID_PRIVATE_KEY`：浏览器推送的 VAPID 密钥对（base64url，`npx web-push generate-vapid-keys` 生成）。缺一个 = 推送渠道停用。
 * - `VAPID_SUBJECT`：VAPID 联系方式（可选，`mailto:` 或 `https:`；缺省取 https 的 PUBLIC_BASE_URL，否则 `mailto:` + 发件人）。
 * - `PUBLIC_BASE_URL`：游戏对外地址（邮件和推送里的“前往”链接 `PUBLIC_BASE_URL/?goto=system:<编号>`）；不设则外推消息不带链接。
 */

export interface NotifyEnv {
  smtpUrl: string | null;
  smtpFrom: string | null;
  vapidPublicKey: string | null;
  vapidPrivateKey: string | null;
  vapidSubject: string | null;
  publicBaseUrl: string | null;
}

const nz = (v: string | undefined): string | null => (v && v.trim() ? v.trim() : null);

export function readNotifyEnv(env: NodeJS.ProcessEnv = process.env): NotifyEnv {
  return {
    smtpUrl: nz(env.SMTP_URL),
    smtpFrom: nz(env.SMTP_FROM),
    vapidPublicKey: nz(env.VAPID_PUBLIC_KEY),
    vapidPrivateKey: nz(env.VAPID_PRIVATE_KEY),
    vapidSubject: nz(env.VAPID_SUBJECT),
    publicBaseUrl: nz(env.PUBLIC_BASE_URL),
  };
}

/** 一条外推消息（发件箱 payload 里存的就是它，入队时已按 12.4 生成好、已做情报过滤，重启后原样重发） */
export interface ExternalMessage {
  title: string;
  /** 正文（只有星系、星球、大致兵力和时间） */
  body: string;
  /** 时间（玩家本地时间 + 时区） */
  time: string;
  /** 跳转链接；没配置 PUBLIC_BASE_URL 为 null */
  url: string | null;
  level: NotifyLevel;
  type: string;
  goto: string | null;
  notificationId: number | null;
  /** 浏览器通知的 tag（同一合并键替换旧通知） */
  tag: string | null;
  /** 限速摘要（12.3 第 6 步） */
  digest?: boolean;
  /** 摘要合并的条数与标题（最多留 5 个） */
  count?: number;
  titles?: string[];
}

/** 邮件发送器（测试里注入假的） */
export interface EmailTransport {
  send(to: string, mail: { subject: string; text: string }): Promise<void>;
}
/** 浏览器推送目标（push_subscription 一行） */
export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}
/** 浏览器推送发送器（测试里注入假的）；订阅已失效（404 / 410）抛 PushGoneError */
export interface PushTransport {
  send(target: PushTarget, payload: string, opts: { urgency: 'high' | 'normal' | 'low'; ttlS: number }): Promise<void>;
}
export class PushGoneError extends Error {}

/** SMTP 发送器（nodemailer） */
export function smtpTransport(url: string, from: string): EmailTransport {
  const t = createTransport(url);
  return {
    async send(to, mail) {
      await t.sendMail({ from, to, subject: mail.subject, text: mail.text });
    },
  };
}

/** 缺省发件人：SMTP_URL 的用户名是邮箱就用它，否则 noreply@主机 */
export function defaultFrom(smtpUrl: string): string {
  try {
    const u = new URL(smtpUrl);
    const user = decodeURIComponent(u.username);
    return user.includes('@') ? user : `noreply@${u.hostname || 'localhost'}`;
  } catch {
    return 'noreply@localhost';
  }
}

/** Web Push 发送器（web-push，VAPID 签名 + RFC 8291 加密） */
export function webPushTransport(vapid: { subject: string; publicKey: string; privateKey: string }): PushTransport {
  return {
    async send(target, payload, opts) {
      try {
        await sendNotification({ endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } }, payload, {
          vapidDetails: vapid,
          TTL: opts.ttlS,
          urgency: opts.urgency,
          timeout: 15_000,
        });
      } catch (e) {
        if (e instanceof WebPushError && (e.statusCode === 404 || e.statusCode === 410)) throw new PushGoneError(`订阅已失效（${e.statusCode}）`);
        throw e;
      }
    },
  };
}

/** 外部渠道适配器（邮件、浏览器推送） */
export interface ExternalChannelAdapter {
  readonly channel: 'email' | 'push';
  /** 服务器是否配置了该渠道 */
  configured(): boolean;
}

/** 邮件适配器：按 12.4 排版（标题、正文、时间、链接），不带 data 和站内正文 */
export class EmailChannel implements ExternalChannelAdapter {
  readonly channel = 'email' as const;
  constructor(public transport: EmailTransport | null) {}
  configured(): boolean {
    return this.transport != null;
  }
  render(m: ExternalMessage): { subject: string; text: string } {
    const lines = [m.title, '', m.body, '', `时间：${m.time}`];
    if (m.url) lines.push(`前往：${m.url}`);
    lines.push('', '上线后在战报中查看详情。', '—— 星际战舰（系统自动发送，请勿回复；在游戏“设置 → 通知”里可以关闭邮件通知）');
    return { subject: m.title, text: lines.join('\n') };
  }
  async send(to: string, m: ExternalMessage): Promise<void> {
    if (!this.transport) throw new Error('邮件渠道未配置');
    await this.transport.send(to, this.render(m));
  }
}

/** 浏览器推送适配器：JSON 负载（title、body ≤ 120 字、url、goto、id、type、tag），由 Service Worker 显示并处理点击 */
export class PushChannel implements ExternalChannelAdapter {
  readonly channel = 'push' as const;
  constructor(
    public transport: PushTransport | null,
    public publicKey: string | null,
    private readonly bodyMax: number,
  ) {}
  configured(): boolean {
    return this.transport != null;
  }
  render(m: ExternalMessage): string {
    return JSON.stringify({
      title: m.title,
      body: clip(m.body, this.bodyMax),
      url: m.url,
      goto: m.goto,
      id: m.notificationId,
      type: m.type,
      level: m.level,
      tag: m.tag,
    });
  }
  async send(target: PushTarget, m: ExternalMessage): Promise<void> {
    if (!this.transport) throw new Error('推送渠道未配置');
    const urgency = m.level === 'urgent' ? 'high' : m.level === 'important' ? 'normal' : 'low';
    await this.transport.send(target, this.render(m), { urgency, ttlS: m.level === 'urgent' ? 3600 : 6 * 3600 });
  }
}

/** 按环境变量建邮件、推送适配器；配置有误的渠道停用并写日志 */
export function channelsFromEnv(env: NotifyEnv, pushBodyMax: number, log: (m: string) => void): { email: EmailChannel; push: PushChannel } {
  let email: EmailTransport | null = null;
  if (env.smtpUrl) {
    try {
      email = smtpTransport(env.smtpUrl, env.smtpFrom ?? defaultFrom(env.smtpUrl));
    } catch (e) {
      log(`通知：SMTP_URL 无效，邮件渠道停用（${(e as Error).message}）`);
    }
  }
  let push: PushTransport | null = null;
  let publicKey: string | null = null;
  if (env.vapidPublicKey && env.vapidPrivateKey) {
    const subject =
      env.vapidSubject ??
      (env.publicBaseUrl?.startsWith('https:') ? env.publicBaseUrl : `mailto:${env.smtpFrom ?? (env.smtpUrl ? defaultFrom(env.smtpUrl) : 'admin@localhost')}`);
    try {
      // 先校验一次密钥和联系方式（格式不对时这里就抛错，不等到发送才失败）
      getVapidHeaders('https://push.example.invalid', subject, env.vapidPublicKey, env.vapidPrivateKey, 'aes128gcm');
      push = webPushTransport({ subject, publicKey: env.vapidPublicKey, privateKey: env.vapidPrivateKey });
      publicKey = env.vapidPublicKey;
    } catch (e) {
      log(`通知：VAPID 配置无效，浏览器推送停用（${(e as Error).message}）`);
    }
  }
  return { email: new EmailChannel(email), push: new PushChannel(push, publicKey, pushBodyMax) };
}
