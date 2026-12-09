import type { NotifyConfig } from '@xj/shared/config/types';
import {
  NOTIFY_EVENT_TYPES,
  NOTIFY_LEVEL_NAME,
  NOTIFY_LEVELS,
  type NotificationMarkRequest,
  type NotificationQueryRequest,
  type NotificationQueryResult,
  type NotificationSettings,
  type NotificationSettingsRequest,
  type NotificationSettingsResult,
  type NotificationTestResult,
  type NotificationUpdatePayload,
  type NotificationView,
  type NotifyChannel,
  type NotifyChannelStatus,
  type NotifyEventType,
  type NotifyGoto,
  type NotifyLevel,
  type OfflineSummary,
  type OfflineSummaryQueryRequest,
  type PushDeviceView,
  type PushSubscribeRequest,
  type PushUnsubscribeRequest,
} from '@xj/shared/notify/types';
import { fail, type Fail } from '@xj/shared/protocol/errors';
import { MsgType, type NotifyPayload } from '@xj/shared/protocol/messages';
import { membersOf } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import type { PlayerSession } from '../net/session';
import type { NotifyRecipient } from '../services';
import { channelsFromEnv, PushGoneError, readNotifyEnv, type EmailChannel, type EmailTransport, type ExternalMessage, type NotifyEnv, type PushChannel, type PushTransport } from './channels';
import * as repo from './notifyRepo';
import { clip, externalChannels, formatTime, gotoUrl, LEVEL_RANK, mergeKeyOf, normalizeSettings, scrubComposition } from './rules';

/** emit 的负载（与 M6Events.notifyEvent 去掉 type、recipients 相同） */
export interface NotifyEmitPayload {
  title: string;
  text: string;
  /** 外推正文：只写星系、星球、大致兵力和时间（12.4）；缺省用 text（并做舰船型号过滤） */
  externalText?: string;
  goto?: NotifyGoto;
  /** 覆盖配置的级别（少用） */
  level?: NotifyLevel;
  mergeKey?: string;
  /**
   * 附加数据：合并键模板的字段（planetId、systemId、fleetId……）；离线摘要约定：
   * 易主（type controlChanged）带 planetId、from、to；资产损失带 `loss: { kind: 'ship' | 'fleet' | 'structure', name, systemId }`。
   * data 只进站内，永远不进邮件和推送。
   */
  data?: Record<string, unknown>;
  /** false = 调用方已经用 game.notify 弹过横幅，站内只记通知、不再弹（M6 任务 11 接入的 M3～M5 事件用） */
  banner?: boolean;
}

export interface NotifyEmitResult {
  /** 新建的站内通知编号 */
  created: number[];
  /** 被合并（计数 +1）的站内通知编号 */
  merged: number[];
  /** 入队的外推消息条数（含并进摘要的） */
  queued: number;
}

const HOUR_MS = 3_600_000;
/** 每人最多登记的推送设备（暂定） */
export const MAX_PUSH_DEVICES = 10;
/** 一键测试冷却（暂定） */
export const TEST_COOLDOWN_MS = 60_000;
/** 发件箱扫描间隔 */
export const OUTBOX_SCAN_MS = 10_000;
const DIGEST_TITLES = 5;

/**
 * 通知服务（M6 任务 10；《宇宙结构与社交设计》12.3 处理流程；M6 计划工程决定 14）。
 * 1 找接收人 → 2 按设置过滤（事件 × 渠道、预设）→ 3 在线且 10 分钟内有操作只发站内 → 4 同一合并键 10 分钟内只发 1 条、计数累加
 * → 5 免打扰（紧急级默认穿透）→ 6 每人每外部渠道每小时 20 条，超出合并成 1 条摘要 → 7 发件箱发送，失败按 1、5、15 分钟重试，
 * 用完在站内标“推送失败” → 8 发件箱行即发送日志。
 */
export class NotifyService {
  readonly env: NotifyEnv;
  readonly email: EmailChannel;
  readonly push: PushChannel;
  /** 最近一次操作（game.now()，按角色；会话收到 Ping 以外的消息就刷新） */
  private readonly lastActive = new Map<number, number>();
  private readonly watched = new WeakSet<PlayerSession>();
  private readonly lastTest = new Map<number, number>();
  private flushing: Promise<number> | null = null;
  private again = false;
  private shipNames: string[] | null = null;

  constructor(private readonly game: GameServer) {
    this.env = readNotifyEnv();
    const ch = channelsFromEnv(this.env, this.cfg.pushBodyMax, game.log);
    this.email = ch.email;
    this.push = ch.push;
  }

  get cfg(): NotifyConfig {
    return this.game.pack.notify;
  }

  /** 替换渠道发送器（测试注入假的；null = 该渠道停用）。不传的保持不变 */
  configureChannels(o: { email?: EmailTransport | null; push?: PushTransport | null; vapidPublicKey?: string | null; publicBaseUrl?: string | null }): void {
    if (o.email !== undefined) this.email.transport = o.email;
    if (o.push !== undefined) {
      this.push.transport = o.push;
      this.push.publicKey = o.push ? (o.vapidPublicKey ?? this.push.publicKey ?? 'test-vapid-public-key') : null;
    } else if (o.vapidPublicKey !== undefined) this.push.publicKey = o.vapidPublicKey;
    if (o.publicBaseUrl !== undefined) (this.env as { publicBaseUrl: string | null }).publicBaseUrl = o.publicBaseUrl;
  }

  // —— 在线判断（12.3 第 3 步） ——

  /** 记一次操作 */
  touch(charId: number, at = this.game.now()): void {
    this.lastActive.set(charId, at);
  }

  /** 在线且最近 activeWindowS 内有操作 */
  isActive(charId: number, at = this.game.now()): boolean {
    const s = this.game.sessions.get(charId);
    if (!s || s.closed) return false;
    const last = this.lastActive.get(charId);
    return last == null || at - last < this.cfg.activeWindowS * 1000;
  }

  /** 角色上线：记操作时刻，挂上消息和断线监听（断线记“上次下线”，离线摘要的缺省起点） */
  onOnline(charId: number): void {
    this.touch(charId);
    const s = this.game.sessions.get(charId);
    if (!s || this.watched.has(s)) return;
    this.watched.add(s);
    s.ws.on('message', (d: unknown) => {
      const type = Buffer.isBuffer(d) && d.length >= 2 ? d.readUInt16LE(0) : -1;
      if (type !== MsgType.Ping) this.touch(charId);
    });
    s.ws.on('close', () => {
      // 被同一角色的新连接顶掉不算下线（game.ts 已换上新会话）；正常断线时 game.ts 先删会话再触发这里
      if (this.game.sessions.has(charId)) return;
      void this.game.track(repo.setLastOffline(this.game.db, charId, this.game.now(), this.defaultsRow())).catch(() => undefined);
    });
  }

  // —— 接收人 ——

  /** 解析接收人（个人、军团成员、势力成员、授权人），去重、只留存在的角色，升序 */
  async resolve(recipients: readonly NotifyRecipient[], at = this.game.now(), q: Queryable = this.game.db): Promise<number[]> {
    const ids = new Set<number>();
    for (const r of recipients) {
      if (r.kind === 'character') ids.add(Number(r.id));
      else if (r.kind === 'corp') for (const m of await membersOf(q, r.id)) ids.add(Number(m.character_id));
      else if (r.kind === 'polity') for (const id of await repo.polityMembers(q, r.key)) ids.add(id);
      else if (r.kind === 'delegates') for (const id of await repo.delegatesOf(q, r.ownerId, at)) ids.add(id);
    }
    return repo.existingCharacters(
      q,
      [...ids].filter((x) => Number.isInteger(x) && x > 0).sort((a, b) => a - b),
    );
  }

  // —— 事件登记 ——

  /**
   * 发一条通知（各模块也可以发 notifyEvent 事件，效果相同）。只在业务事务提交之后调用；自己开事务，不能在事务里调。
   * mergeKey 缺省按配置模板和 data 生成。
   */
  async emit(type: NotifyEventType, recipients: readonly NotifyRecipient[], payload: NotifyEmitPayload, mergeKey?: string): Promise<NotifyEmitResult> {
    const out: NotifyEmitResult = { created: [], merged: [], queued: 0 };
    const def = this.cfg.events[type];
    if (!def) {
      this.game.log(`通知：未知事件类型 ${type}`);
      return out;
    }
    const at = this.game.now();
    const level: NotifyLevel = payload.level && NOTIFY_LEVELS.includes(payload.level) ? payload.level : def.level;
    const data = payload.data ?? {};
    const key = mergeKeyOf(type, def.mergeKey, data, mergeKey ?? payload.mergeKey);
    const goto = payload.goto ?? this.gotoOf(data);
    const ids = await this.resolve(recipients, at);
    if (!ids.length) return out;
    const extTitle = this.scrub(payload.title);
    const extBody = this.scrub(payload.externalText ?? payload.text);
    const added: repo.NotificationRow[] = [];
    const updated: repo.NotificationRow[] = [];
    await this.game.db.tx(async (q) => {
      const settings = await repo.lockSettings(q, ids, this.defaultsRow(), at);
      for (const charId of ids) {
        const s = this.toSettings(settings.get(charId) ?? null);
        if (key) {
          const m = await repo.mergeTarget(q, charId, key, at - this.cfg.mergeWindowS * 1000);
          if (m) {
            updated.push(
              await repo.bumpNotification(q, m.id, { title: payload.title, text: payload.text, externalText: payload.externalText ?? null, goto, data, at }),
            );
            continue;
          }
        }
        const n = await repo.insertNotification(q, {
          charId,
          type,
          level,
          title: payload.title,
          text: payload.text,
          externalText: payload.externalText ?? null,
          goto,
          data,
          mergeKey: key,
          at,
        });
        added.push(n);
        const chans = externalChannels(this.cfg, s, type, level, { at, active: this.isActive(charId, at) });
        if (!chans.length) continue;
        const msg = this.message(n, extTitle, extBody, s.dnd.tzOffsetMin, key);
        for (const ch of chans) out.queued += await this.enqueue(q, charId, ch, msg, at, false);
      }
    });
    out.created = added.map((n) => n.id);
    out.merged = updated.map((n) => n.id);
    await this.pushInApp(added, updated, payload.banner !== false);
    if (out.queued) void this.game.track(this.flush());
    return out;
  }

  /** 站内渠道：在线的人推 NotificationUpdate（253），新建的紧急 / 重要级再弹横幅（Notify 206，负载带 type、goto、id） */
  private async pushInApp(added: repo.NotificationRow[], updated: repo.NotificationRow[], withBanner = true): Promise<void> {
    const by = new Map<number, { added: NotificationView[]; updated: NotificationView[] }>();
    for (const [list, kind] of [
      [added, 'added'],
      [updated, 'updated'],
    ] as const) {
      for (const n of list) {
        if (!this.game.sessions.has(n.character_id)) continue;
        const e = by.get(n.character_id) ?? { added: [], updated: [] };
        e[kind].push(this.view(n));
        by.set(n.character_id, e);
      }
    }
    for (const [charId, e] of by) {
      const u: NotificationUpdatePayload = { unread: await repo.unreadCount(this.game.db, charId) };
      if (e.added.length) u.added = e.added;
      if (e.updated.length) u.updated = e.updated;
      this.game.sendTo(charId, MsgType.NotificationUpdate, u);
      for (const v of e.added) {
        if (v.level === 'normal' || !withBanner) continue;
        const banner: NotifyPayload = { level: v.level, text: v.title, type: v.type, goto: v.goto ?? undefined, id: v.id };
        this.game.sendTo(charId, MsgType.Notify, banner);
      }
    }
  }

  /**
   * 入队一条外推（12.3 第 6 步限速在这里）：邮件要求账号已激活（激活即视为已验证）；推送每台设备一行。
   * 过去一小时该渠道已有 ratePerHour 条时，并进一条摘要（窗口腾出空位时发）。bypassRate = 一键测试。返回入队条数。
   */
  private async enqueue(q: Queryable, charId: number, ch: 'email' | 'push', msg: ExternalMessage, at: number, bypassRate: boolean): Promise<number> {
    let targets: (number | null)[];
    if (ch === 'email') {
      if (!this.email.configured()) return 0;
      const e = await repo.emailOf(q, charId);
      if (!e?.active) return 0;
      targets = [null];
    } else {
      if (!this.push.configured()) return 0;
      targets = (await repo.pushSubsOf(q, charId)).map((s) => Number(s.id));
      if (!targets.length) return 0;
    }
    if (!bypassRate) {
      const w = await repo.externalSentInWindow(q, charId, ch, at - HOUR_MS);
      if (w.n >= this.cfg.ratePerHour) {
        for (const sub of targets) {
          const d = await repo.pendingDigest(q, charId, ch, sub);
          if (d) await repo.setOutboxPayload(q, d.id, this.digestAdd(d.payload as unknown as ExternalMessage, msg) as unknown as Record<string, unknown>);
          else
            await repo.insertOutbox(q, {
              notificationId: null,
              charId,
              channel: ch,
              subscriptionId: sub,
              payload: this.digestAdd(null, msg) as unknown as Record<string, unknown>,
              nextAt: (w.oldest ?? at) + HOUR_MS,
              at,
            });
        }
        return targets.length;
      }
    }
    for (const sub of targets)
      await repo.insertOutbox(q, { notificationId: msg.notificationId, charId, channel: ch, subscriptionId: sub, payload: msg as unknown as Record<string, unknown>, nextAt: at, at });
    return targets.length;
  }

  /** 把一条消息并进摘要 */
  private digestAdd(d: ExternalMessage | null, m: ExternalMessage): ExternalMessage {
    const count = (d?.count ?? 0) + 1;
    const titles = [...(d?.titles ?? []), m.title].slice(-DIGEST_TITLES);
    const level = d && LEVEL_RANK[d.level] > LEVEL_RANK[m.level] ? d.level : m.level;
    return {
      title: `【摘要】过去 1 小时还有 ${count} 条通知`,
      body: `${titles.join('；')}${count > titles.length ? ' 等' : ''}。上线后在通知中心查看全部。`,
      time: m.time,
      url: gotoUrl(this.env.publicBaseUrl, null),
      level,
      type: 'system',
      goto: null,
      notificationId: null,
      tag: 'digest',
      digest: true,
      count,
      titles,
    };
  }

  /** 生成外推消息（12.4：标题带级别，正文只有外推正文，时间按玩家时区，链接定位战略地图） */
  private message(n: repo.NotificationRow, title: string, body: string, tz: number, key: string | null): ExternalMessage {
    const level = n.level as NotifyLevel;
    return {
      title: title.startsWith('【') ? title : `【${NOTIFY_LEVEL_NAME[level]}】${title}`,
      body,
      time: formatTime(n.created_at, tz),
      url: gotoUrl(this.env.publicBaseUrl, n.goto),
      level,
      type: n.type,
      goto: n.goto,
      notificationId: n.id,
      tag: key,
    };
  }

  /** 舰船型号名过滤（情报不外泄的兜底） */
  private scrub(text: string): string {
    this.shipNames ??= Object.keys(this.game.pack.ships)
      .map((k) => this.game.pack.names[k])
      .filter((x): x is string => !!x && x.length >= 2)
      .sort((a, b) => b.length - a.length);
    return scrubComposition(text, this.shipNames);
  }

  /** 缺省跳转：data 里的星系，或星球所在星系 */
  private gotoOf(data: Record<string, unknown>): NotifyGoto | null {
    const sys = Number(data.systemId);
    if (Number.isInteger(sys) && this.game.map.systems[sys]) return `system:${sys}`;
    const planet = this.game.map.planets[Number(data.planetId)];
    return planet ? `system:${planet.systemId}` : null;
  }

  // —— 发件箱（12.3 第 7 步） ——

  /** 发送所有到期的外推消息；并发调用会合并成一轮（期间新到的再跑一轮）。返回处理条数 */
  flush(): Promise<number> {
    if (this.flushing) {
      this.again = true;
      return this.flushing;
    }
    this.flushing = (async () => {
      let total = 0;
      do {
        this.again = false;
        total += await this.flushOnce();
      } while (this.again);
      return total;
    })().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async flushOnce(): Promise<number> {
    let total = 0;
    for (;;) {
      const due = await repo.dueOutbox(this.game.db, this.game.now(), 100);
      for (const row of due) await this.deliver(row);
      total += due.length;
      if (due.length < 100) return total;
    }
  }

  private async deliver(row: repo.OutboxRow): Promise<void> {
    const msg = row.payload as unknown as ExternalMessage;
    const db = this.game.db;
    let outcome: { ok: true } | { ok: false; drop: boolean; error: string; gone?: boolean };
    try {
      if (row.channel === 'email') {
        if (!this.email.configured()) outcome = { ok: false, drop: true, error: 'unconfigured' };
        else {
          const e = await repo.emailOf(db, row.character_id);
          if (!e?.active) outcome = { ok: false, drop: true, error: 'noAddress' };
          else {
            await this.email.send(e.email, msg);
            outcome = { ok: true };
          }
        }
      } else {
        const sub = row.subscription_id == null ? null : await repo.pushSubById(db, row.subscription_id);
        if (!sub || Number(sub.character_id) !== Number(row.character_id)) outcome = { ok: false, drop: true, error: 'noSubscription' };
        else if (!this.push.configured()) outcome = { ok: false, drop: true, error: 'unconfigured' };
        else {
          await this.push.send(sub, msg);
          outcome = { ok: true };
        }
      }
    } catch (e) {
      outcome = e instanceof PushGoneError ? { ok: false, drop: true, error: 'subscriptionGone', gone: true } : { ok: false, drop: false, error: clip(String((e as Error)?.message ?? e), 500) };
    }
    const at = this.game.now();
    const fn = await db.tx(async (q): Promise<repo.NotificationRow | null> => {
      const cur = await repo.lockOutbox(q, row.id);
      if (!cur) return null;
      const attempts = cur.attempts + 1;
      if (outcome.ok) {
        await repo.finishOutbox(q, row.id, { status: 'sent', attempts, sentAt: at, error: null });
        if (cur.notification_id != null) await repo.addNotificationChannel(q, cur.notification_id, 'pushed', cur.channel, at);
        if (cur.subscription_id != null) await repo.pushSubResult(q, cur.subscription_id, true, at);
        return null;
      }
      if (outcome.drop) {
        await repo.finishOutbox(q, row.id, { status: 'dropped', attempts, error: outcome.error });
        if (outcome.gone && cur.subscription_id != null) await repo.deletePushSubById(q, cur.subscription_id);
        return null;
      }
      if (cur.subscription_id != null) await repo.pushSubResult(q, cur.subscription_id, false, at);
      const delays = this.cfg.retryDelaysS;
      if (attempts <= delays.length) {
        await repo.finishOutbox(q, row.id, { status: 'pending', attempts, nextAt: at + delays[attempts - 1] * 1000, error: outcome.error });
        return null;
      }
      await repo.finishOutbox(q, row.id, { status: 'failed', attempts, error: outcome.error });
      return cur.notification_id != null ? repo.addNotificationChannel(q, cur.notification_id, 'push_failed', cur.channel, at) : null;
    });
    if (fn && this.game.sessions.has(fn.character_id)) {
      this.game.sendTo(fn.character_id, MsgType.NotificationUpdate, {
        unread: await repo.unreadCount(db, fn.character_id),
        updated: [this.view(fn)],
      } satisfies NotificationUpdatePayload);
    }
  }

  // —— 查询与设置（消息 540～546） ——

  /** NotificationQuery（540） */
  async query(charId: number, p: NotificationQueryRequest): Promise<NotificationQueryResult | Fail> {
    const limit = p?.limit == null ? 50 : Number(p.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail('INVALID_INPUT', { field: 'limit' });
    if (p?.before != null && !Number.isInteger(Number(p.before))) return fail('INVALID_INPUT', { field: 'before' });
    if (p?.level != null && !NOTIFY_LEVELS.includes(p.level)) return fail('INVALID_INPUT', { field: 'level' });
    if (p?.type != null && !(NOTIFY_EVENT_TYPES as readonly string[]).includes(p.type)) return fail('INVALID_INPUT', { field: 'type' });
    const rows = await repo.listNotifications(this.game.db, charId, {
      before: p?.before == null ? undefined : Number(p.before),
      limit: limit + 1,
      level: p?.level,
      type: p?.type,
      unreadOnly: !!p?.unreadOnly,
    });
    return { items: rows.slice(0, limit).map((r) => this.view(r)), unread: await repo.unreadCount(this.game.db, charId), hasMore: rows.length > limit };
  }

  /** NotificationMark（541）：标为已读，推 NotificationUpdate */
  async mark(charId: number, p: NotificationMarkRequest): Promise<{ unread: number; readIds: number[] } | Fail> {
    let ids: number[] | 'all';
    if (p?.all) ids = 'all';
    else if (Array.isArray(p?.ids) && p.ids.length <= 500 && p.ids.every((x) => Number.isInteger(x) && x > 0)) ids = p.ids;
    else return fail('INVALID_INPUT', { field: 'ids' });
    const readIds = await repo.markRead(this.game.db, charId, ids, this.game.now());
    const unread = await repo.unreadCount(this.game.db, charId);
    if (readIds.length) this.game.sendTo(charId, MsgType.NotificationUpdate, { unread, readIds } satisfies NotificationUpdatePayload);
    return { unread, readIds };
  }

  /** NotificationSettings（542）：不带 settings = 读取；带 = 保存 */
  async settings(charId: number, p: NotificationSettingsRequest): Promise<NotificationSettingsResult | Fail> {
    if (p?.settings !== undefined) {
      const s = normalizeSettings(p.settings);
      if (!s) return fail('INVALID_INPUT', { field: 'settings' });
      await repo.upsertSetting(
        this.game.db,
        charId,
        {
          matrix: s.matrix as Record<string, string[]>,
          preset: s.preset,
          dndStart: s.dnd.start,
          dndEnd: s.dnd.end,
          dndTz: s.dnd.tzOffsetMin,
          dndUrgent: s.dnd.urgentBypass,
          minLevel: s.minLevel,
          alwaysExternal: s.alwaysExternal,
        },
        this.game.now(),
      );
    }
    return this.settingsView(charId);
  }

  async settingsOf(charId: number, q: Queryable = this.game.db): Promise<NotificationSettings> {
    return this.toSettings(await repo.settingOf(q, charId));
  }

  async settingsView(charId: number): Promise<NotificationSettingsResult> {
    return { settings: await this.settingsOf(charId), channels: await this.channelStatus(charId), devices: await this.devices(charId) };
  }

  /** 渠道可用性（未配置环境变量 = unconfigured；邮件另看账号是否已激活） */
  async channelStatus(charId: number): Promise<NotifyChannelStatus> {
    let email: NotifyChannelStatus['email'] = 'unconfigured';
    if (this.email.configured()) email = (await repo.emailOf(this.game.db, charId))?.active ? 'ok' : 'noAddress';
    return { email, push: this.push.configured() ? 'ok' : 'unconfigured', vapidPublicKey: this.push.configured() ? this.push.publicKey : null };
  }

  async devices(charId: number): Promise<PushDeviceView[]> {
    return (await repo.pushSubsOf(this.game.db, charId)).map((r) => ({
      id: Number(r.id),
      label: r.label,
      createdAt: Number(r.created_at),
      lastOkAt: r.last_ok_at == null ? null : Number(r.last_ok_at),
    }));
  }

  /** PushSubscribe（543）：登记一台浏览器（同一 endpoint 覆盖） */
  async subscribe(charId: number, p: PushSubscribeRequest): Promise<{ devices: PushDeviceView[] } | Fail> {
    const endpoint = p?.endpoint;
    if (typeof endpoint !== 'string' || endpoint.length > 2048 || !/^https:\/\/\S+$/.test(endpoint)) return fail('INVALID_INPUT', { field: 'endpoint' });
    const b64 = /^[A-Za-z0-9_\-+/=]+$/;
    const p256dh = p?.keys?.p256dh;
    const auth = p?.keys?.auth;
    if (typeof p256dh !== 'string' || p256dh.length > 200 || !b64.test(p256dh)) return fail('INVALID_INPUT', { field: 'p256dh' });
    if (typeof auth !== 'string' || auth.length > 100 || !b64.test(auth)) return fail('INVALID_INPUT', { field: 'auth' });
    if (p.label != null && typeof p.label !== 'string') return fail('INVALID_INPUT', { field: 'label' });
    const label = clip(String(p.label ?? '').trim(), 40);
    const r = await this.game.db.tx(async (q) => {
      const mine = await repo.pushSubsOf(q, charId);
      if (!mine.some((s) => s.endpoint === endpoint) && mine.length >= MAX_PUSH_DEVICES) return fail('INVALID_INPUT', { reason: 'tooManyDevices', max: MAX_PUSH_DEVICES });
      await repo.upsertPushSub(q, { charId, endpoint, p256dh, auth, label, at: this.game.now() });
      return null;
    });
    if (r) return r;
    return { devices: await this.devices(charId) };
  }

  /** PushUnsubscribe（544）：删除一台设备（按编号或 endpoint） */
  async unsubscribe(charId: number, p: PushUnsubscribeRequest): Promise<{ devices: PushDeviceView[] } | Fail> {
    const by: { id?: number; endpoint?: string } = {};
    if (p?.id != null) {
      if (!Number.isInteger(p.id)) return fail('INVALID_INPUT', { field: 'id' });
      by.id = p.id;
    } else if (typeof p?.endpoint === 'string' && p.endpoint.length <= 2048) by.endpoint = p.endpoint;
    else return fail('INVALID_INPUT', { field: 'id' });
    await this.game.db.tx((q) => repo.deletePushSub(q, charId, by));
    return { devices: await this.devices(charId) };
  }

  /** NotificationTest（545）：站内一条测试通知，并向邮箱和每台已登记的浏览器各发一条（不看设置、在线、免打扰和限速） */
  async test(charId: number): Promise<NotificationTestResult | Fail> {
    const at = this.game.now();
    const last = this.lastTest.get(charId);
    if (last != null && at - last < TEST_COOLDOWN_MS) return fail('ON_COOLDOWN', { remainingS: Math.ceil((TEST_COOLDOWN_MS - (at - last)) / 1000) });
    this.lastTest.set(charId, at);
    const status = await this.channelStatus(charId);
    const res: NotificationTestResult = { email: status.email === 'ok' ? 'queued' : status.email, push: 0 };
    const title = '通知测试';
    const text = '这是一条测试通知。能看到它，说明这个渠道工作正常。';
    const added = await this.game.db.tx(async (q) => {
      const s = this.toSettings((await repo.lockSettings(q, [charId], this.defaultsRow(), at)).get(charId) ?? null);
      const n = await repo.insertNotification(q, { charId, type: 'system', level: 'normal', title, text, externalText: null, goto: null, data: { test: true }, mergeKey: null, at });
      const msg = this.message(n, title, text, s.dnd.tzOffsetMin, null);
      if (res.email === 'queued') await this.enqueue(q, charId, 'email', msg, at, true);
      if (status.push === 'ok') res.push = await this.enqueue(q, charId, 'push', msg, at, true);
      return n;
    });
    await this.pushInApp([added], []);
    await this.flush();
    return res;
  }

  /** OfflineSummaryQuery（546）：离线期间的战报、领土变化、资产损失、未读数 */
  async offlineSummary(charId: number, p: OfflineSummaryQueryRequest): Promise<OfflineSummary | Fail> {
    const until = this.game.now();
    let since: number;
    if (p?.since != null) {
      if (!Number.isFinite(Number(p.since))) return fail('INVALID_INPUT', { field: 'since' });
      since = Number(p.since);
    } else since = (await repo.settingOf(this.game.db, charId))?.last_offline_at ?? until - 24 * HOUR_MS;
    since = Math.max(since, until - this.cfg.keepDays * 24 * HOUR_MS);
    const db = this.game.db;
    const sysName = (id: number) => this.game.map.systems[id]?.name ?? `#${id}`;
    const reports = (await repo.reportsBetween(db, charId, since, until, 50)).map((r) => ({ id: r.id, systemId: r.system_id, at: r.created_at, title: `${sysName(r.system_id)} 战报` }));
    const territory: OfflineSummary['territory'] = [];
    for (const n of await repo.notificationsBetween(db, charId, since, until, ['controlChanged'], 50)) {
      const planetId = Number(n.data.planetId);
      if (!Number.isInteger(planetId)) continue;
      const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
      territory.push({ planetId, from: str(n.data.from), to: str(n.data.to), at: Number(n.updated_at) });
    }
    const losses: OfflineSummary['losses'] = [];
    for (const n of await repo.lossNotificationsBetween(db, charId, since, until, 50)) {
      const l = n.data.loss as { kind?: string; name?: string; systemId?: number } | undefined;
      if (!l || (l.kind !== 'ship' && l.kind !== 'fleet' && l.kind !== 'structure')) continue;
      losses.push({ kind: l.kind, name: String(l.name ?? ''), systemId: Number(l.systemId ?? 0), at: Number(n.created_at) });
    }
    return { since, until, reports, territory, losses, unreadNotifications: await repo.unreadCount(db, charId), unreadMail: 0 };
  }

  /** 每日清理：站内通知保留 keepDays 天 */
  async purge(at = this.game.now()): Promise<number> {
    return this.game.db.tx((q) => repo.purgeBefore(q, at - this.cfg.keepDays * 24 * HOUR_MS));
  }

  // —— 转换 ——

  view(r: repo.NotificationRow): NotificationView {
    return {
      id: Number(r.id),
      type: r.type as NotifyEventType,
      level: r.level as NotifyLevel,
      title: r.title,
      text: r.text,
      goto: (r.goto as NotifyGoto | null) ?? null,
      count: Number(r.count),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      readAt: r.read_at == null ? null : Number(r.read_at),
      pushed: r.pushed as NotifyChannel[],
      pushFailed: r.push_failed as NotifyChannel[],
    };
  }

  private defaultsRow() {
    const d = this.cfg.defaults;
    return { preset: d.preset, dndStart: d.dnd.start, dndEnd: d.dnd.end, dndUrgent: d.dnd.urgentBypass, minLevel: d.minLevel };
  }

  private toSettings(r: repo.SettingRow | null): NotificationSettings {
    const d = this.cfg.defaults;
    if (!r) return { matrix: {}, preset: d.preset, dnd: { start: d.dnd.start, end: d.dnd.end, tzOffsetMin: 0, urgentBypass: d.dnd.urgentBypass }, minLevel: d.minLevel, alwaysExternal: false };
    return {
      matrix: r.matrix as NotificationSettings['matrix'],
      preset: r.preset as NotificationSettings['preset'],
      dnd: { start: Number(r.dnd_start), end: Number(r.dnd_end), tzOffsetMin: Number(r.dnd_tz_offset), urgentBypass: !!r.dnd_urgent },
      minLevel: r.min_level as NotifyLevel,
      alwaysExternal: !!r.always_external,
    };
  }
}
