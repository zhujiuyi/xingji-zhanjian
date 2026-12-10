import type { NotifyConfig } from '@xj/shared/config/types';
import {
  NOTIFY_EVENT_TYPES,
  NOTIFY_LEVELS,
  type NotificationMarkRequest,
  type NotificationQueryRequest,
  type NotificationQueryResult,
  type NotificationUpdatePayload,
  type NotificationView,
  type NotifyEventType,
  type NotifyGoto,
  type NotifyLevel,
  type OfflineSummary,
  type OfflineSummaryQueryRequest,
} from '@xj/shared/notify/types';
import { fail, type Fail } from '@xj/shared/protocol/errors';
import { MsgType, type NotifyPayload } from '@xj/shared/protocol/messages';
import { membersOf } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import type { PlayerSession } from '../net/session';
import type { NotifyRecipient } from '../services';
import * as repo from './notifyRepo';
import { delegationLogOf, namesOf } from '../military/delegationRepo';
import { mergeKeyOf } from './rules';

/** emit 的负载（与 M6Events.notifyEvent 去掉 type、recipients 相同） */
export interface NotifyEmitPayload {
  title: string;
  text: string;
  goto?: NotifyGoto;
  /** 覆盖配置的级别（少用） */
  level?: NotifyLevel;
  mergeKey?: string;
  /**
   * 附加数据：合并键模板的字段（planetId、systemId、fleetId……）；离线摘要约定：
   * 易主（type controlChanged）带 planetId、from、to；资产损失带 `loss: { kind: 'ship' | 'fleet' | 'structure', name, systemId }`。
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
}

const HOUR_MS = 3_600_000;

/**
 * 通知服务（M6 任务 10；《宇宙结构与社交设计》12.3；M6 计划工程决定 14）。只有站内渠道（2026-12-09 用户拍板去掉邮件和浏览器推送）：
 * 1 找接收人 → 2 同一合并键 10 分钟内只发 1 条、计数累加 → 3 写站内通知，在线的人推 NotificationUpdate，紧急 / 重要级弹横幅。
 * 下线时记“上次下线时刻”，上线后用离线摘要补看。
 */
export class NotifyService {
  private readonly watched = new WeakSet<PlayerSession>();
  allianceMembers?: (q: Queryable, allianceId: number, at: number) => Promise<number[]>;
  unreadMailOf: (charId: number) => Promise<number> = async () => 0;

  constructor(private readonly game: GameServer) {}

  get cfg(): NotifyConfig {
    return this.game.pack.notify;
  }

  /** 角色上线：挂上断线监听（断线记“上次下线”，离线摘要的缺省起点） */
  onOnline(charId: number): void {
    const s = this.game.sessions.get(charId);
    if (!s || this.watched.has(s)) return;
    this.watched.add(s);
    s.ws.on('close', () => {
      // 被同一角色的新连接顶掉不算下线（game.ts 已换上新会话）；正常断线时 game.ts 先删会话再触发这里
      if (this.game.sessions.has(charId)) return;
      void this.game.track(repo.setLastOffline(this.game.db, charId, this.game.now())).catch(() => undefined);
    });
  }

  // —— 接收人 ——

  /** 解析接收人（个人、军团成员、势力成员、授权人），去重、只留存在的角色，升序 */
  async resolve(recipients: readonly NotifyRecipient[], at = this.game.now(), q: Queryable = this.game.db): Promise<number[]> {
    const ids = new Set<number>();
    for (const r of recipients) {
      if (r.kind === 'character') ids.add(Number(r.id));
      else if (r.kind === 'corp') for (const m of await membersOf(q, r.id)) ids.add(Number(m.character_id));
      else if (r.kind === 'alliance') for (const id of await this.allianceMembers?.(q, r.id, at) ?? []) ids.add(id);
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
    const out: NotifyEmitResult = { created: [], merged: [] };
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
    const added: repo.NotificationRow[] = [];
    const updated: repo.NotificationRow[] = [];
    await this.game.db.tx(async (q) => {
      await repo.lockRecipients(q, ids, at);
      for (const charId of ids) {
        if (key) {
          const m = await repo.mergeTarget(q, charId, key, at - this.cfg.mergeWindowS * 1000);
          if (m) {
            updated.push(await repo.bumpNotification(q, m.id, { title: payload.title, text: payload.text, goto, data, at }));
            continue;
          }
        }
        added.push(await repo.insertNotification(q, { charId, type, level, title: payload.title, text: payload.text, goto, data, mergeKey: key, at }));
      }
    });
    out.created = added.map((n) => n.id);
    out.merged = updated.map((n) => n.id);
    await this.pushInApp(added, updated, payload.banner !== false);
    return out;
  }

  /** 已落库的 GM 公告走站内通知和横幅。 */
  publishAnnouncements(rows: repo.NotificationRow[]): Promise<void> {
    return this.pushInApp(rows, []);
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

  /** 缺省跳转：data 里的星系，或星球所在星系 */
  private gotoOf(data: Record<string, unknown>): NotifyGoto | null {
    const sys = Number(data.systemId);
    if (Number.isInteger(sys) && this.game.map.systems[sys]) return `system:${sys}`;
    const planet = this.game.map.planets[Number(data.planetId)];
    return planet ? `system:${planet.systemId}` : null;
  }

  // —— 查询（消息 540、541、546） ——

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

  /** 测试通知（GM notify-test）：给角色发一条站内系统通知（在线时推送并刷新未读数） */
  async test(charId: number): Promise<{ id: number }> {
    const at = this.game.now();
    const n = await repo.insertNotification(this.game.db, {
      charId,
      type: 'system',
      level: 'normal',
      title: '通知测试',
      text: '这是一条测试通知。能看到它，说明站内通知工作正常。',
      goto: null,
      data: { test: true },
      mergeKey: null,
      at,
    });
    await this.pushInApp([n], []);
    return { id: Number(n.id) };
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
    const [unreadNotifications, unreadMail, log] = await Promise.all([
      repo.unreadCount(db, charId), this.unreadMailOf(charId), delegationLogOf(db, charId, 50, { since, until }),
    ]);
    const names = await namesOf(db, [...new Set(log.map((l) => Number(l.grantee_id)))]);
    const delegation = log.map((l) => ({
      at: Number(l.at), granteeName: names.get(Number(l.grantee_id)) ?? `#${l.grantee_id}`,
      fleetId: l.fleet_id != null ? Number(l.fleet_id) : null, action: l.action,
    }));
    return { since, until, reports, territory, losses, unreadNotifications, unreadMail, ...(delegation.length ? { delegation } : {}) };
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
    };
  }
}
