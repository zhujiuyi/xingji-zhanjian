import type { FactionKey } from '@xj/shared/config/types';
import type { CorpBoardAction, CorpBoardView } from '@xj/shared/corp/board';
import {
  CORP_PERMISSIONS,
  HANGAR_DIVISION_DEFAULT_NAME,
  HANGAR_DIVISIONS,
  WALLET_DIVISION_DEFAULT_NAME,
  WALLET_DIVISIONS,
  type CorpApplicationView,
  type CorpDirectoryEntry,
  type CorpHangarItem,
  type CorpHangarMovePayload,
  type CorpMemberActionPayload,
  type CorpMemberView,
  type CorpPermission,
  type CorpRecruitPayload,
  type CorpRoleEditPayload,
  type CorpSettingsPayload,
  type CorpTag,
  type CorpView,
  type CorpWalletLedgerEntry,
  type CorpWalletTransferPayload,
  type HangarDivision,
  type MyCorpView,
  type WalletDivision,
} from '@xj/shared/corp/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { AssetError, bail, whereIs } from '../asset/assetService';
import { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import type { ItemRow } from '../db/rows';
import { createItem } from '../db/repos/itemRepo';
import { addBalance, balanceOf, lockWallets, walletKeyOf } from '../db/repos/walletRepo';
import { moveMoney } from '../economy/escrow';
import { factionOf } from '../faction/index';
import { addContribution } from '../faction/factionRepo';
import type { GameServer } from '../game';
import { announcementsOf, applyBoardAction, calendarOf } from './board';
import * as R from './corpRepo';

const WEEK_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;
/** 解散执行时还有出价或建筑：推迟这么久再试 */
const DISBAND_RETRY_MS = 3_600_000;
const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);

/**
 * 军团（M4 任务 7；《宇宙结构与社交设计》第 8 章）：创建、申请 / 邀请、成员与职位权限、钱包分部、成员税、贡献池、
 * 军团仓库（办公室所在空间站，6 个分区）、解散（24 小时冷静期）。写操作按角色串行、一个事务，先锁军团行。
 */
export class CorpService {
  /**
   * 解散的挂接点（M5 任务 13，corp/index 登记；M5 工程决定 14、《宇宙结构与社交设计》8.8）。
   * blocker：发起解散的前提（没有进行中的竞拍出价、没有玩家建筑），返回阻碍原因，没有为 null；
   * onDissolve：冷静期满执行解散时在同一事务里调用（封地全部收回进下一批），返回提交后要做的事（发 fiefChanged 等）。
   */
  dissolveHooks: {
    blocker?: (q: Queryable, corpId: number) => Promise<string | null>;
    onDissolve?: (q: Queryable, corpId: number) => Promise<(() => void) | void>;
  } = {};

  /** 事务内的联盟名称保留、解散清理与成员税分账。 */
  readonly allianceHooks: {
    reservedLabel?: (q: Queryable, name: string, ticker: string) => Promise<boolean>;
    onDissolve?: (q: Queryable, fx: Effects, corpId: number, now: number) => Promise<void>;
    taxShare?: (q: Queryable, corpId: number, revenue: number, now: number) => Promise<{ allianceId: number; amount: number } | null>;
  } = {};

  /**
   * 军团办公室的挂接点（M5 任务 12，玩家空间站）：check 开办公室前校验（可 bail）；
   * rent 付一周租金，返回 null = 不是玩家空间站（按 NPC 站收 S15），false = 付不起。
   */
  officeHooks: {
    check?: (q: Queryable, stationId: number) => Promise<void>;
    rent?: (q: Queryable, corpId: number, stationId: number, now: number) => Promise<boolean | null>;
  } = {};

  constructor(private readonly game: GameServer) {}

  async board(charId: number): Promise<Fail | CorpBoardView> {
    const q = this.game.db;
    try {
      const { corp, perms } = await this.me(q, charId);
      return {
        announcements: await announcementsOf(q, corp.id),
        events: await calendarOf(q, corp.id, this.game.now()),
        canAnnounce: perms.has('comm.announce'),
        canSchedule: perms.has('comm.calendar'),
      };
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  async boardAction(charId: number, p: CorpBoardAction): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const { corp, roles } = await this.me(q, charId, true);
      const member = await R.memberOf(q, charId);
      if (!member || member.corp_id !== corp.id) return bail('NO_PERMISSION');
      await applyBoardAction(q, { charId, corpId: corp.id, permissions: this.permsOf(member, corp, roles) }, p, this.game.map, now);
      for (const m of await R.membersOf(q, corp.id)) fx.push(m.character_id, 'corp');
      return null;
    });
  }

  async showAnnouncements(charId: number): Promise<void> {
    await this.game.db.query(`insert into character_last_seen (character_id, seen_at) values ($1, $2)
      on conflict (character_id) do update set seen_at = greatest(character_last_seen.seen_at, excluded.seen_at)`, [charId, this.game.now()]);
    const member = await R.memberOf(this.game.db, charId);
    if (!member) return;
    const announcements = await announcementsOf(this.game.db, member.corp_id);
    if (announcements.length) this.game.notify(charId, 'important', `军团公告 · ${announcements.map((a) => a.title).join(' / ')}`);
  }

  private async canSucceedLeader(q: Queryable, m: R.MemberRow, corp: R.CorpRow, roles: R.RoleRow[], now: number): Promise<boolean> {
    if (corp.leader_id === m.character_id || corp.disband_at != null || corp.disbanded_at != null
      || !roles.some((r) => r.preset === 'deputy' && m.role_ids.includes(r.id))) return false;
    if (this.game.sessions.has(corp.leader_id)) return false;
    const [leader] = await q.query<{ at: number }>(
      `select coalesce(s.seen_at, c.created_at) as at from character c left join character_last_seen s on s.character_id = c.id where c.id = $1`,
      [corp.leader_id],
    );
    return now - Math.max(leader?.at ?? corp.created_at, corp.leader_since) >= this.k.leaderInactiveDays * DAY_MS;
  }

  private get k() {
    return this.game.pack.corp;
  }

  private async op<T>(charId: number, fn: (q: Queryable, fx: Effects, now: number) => Promise<T>): Promise<Fail | T> {
    const fx = new Effects();
    try {
      const r = await this.game.assets.queue.run(charId, () => this.game.db.tx((q) => fn(q, fx, this.game.now())));
      fx.flush(this.game);
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  // ———————————————— 权限 ————————————————

  private permsOf(m: R.MemberRow, corp: R.CorpRow, roles: R.RoleRow[]): Set<CorpPermission> {
    if (corp.leader_id === m.character_id) return new Set(CORP_PERMISSIONS);
    const out = new Set<CorpPermission>();
    for (const r of roles) {
      if (!m.role_ids.includes(Number(r.id))) continue;
      for (const p of r.permissions) {
        if (p === '*') CORP_PERMISSIONS.forEach((x) => out.add(x));
        else out.add(p as CorpPermission);
      }
    }
    return out;
  }

  /** 角色所在军团、成员行和权限；没有军团时 bail */
  private async me(q: Queryable, charId: number, lockCorp = false) {
    const m = await R.memberOf(q, charId);
    if (!m) bail('INVALID_INPUT', { reason: 'noCorp' });
    const corp = await R.corpById(q, m!.corp_id, lockCorp);
    if (!corp) bail('INVALID_INPUT', { reason: 'noCorp' });
    const roles = await R.rolesOf(q, corp!.id);
    return { m: m!, corp: corp!, roles, perms: this.permsOf(m!, corp!, roles), leader: corp!.leader_id === charId };
  }

  private need(perms: Set<CorpPermission>, p: CorpPermission): void {
    if (!perms.has(p)) bail('NO_PERMISSION', { permission: p });
  }

  // ———————————————— 创建 ————————————————

  async create(charId: number, p: { name: string; ticker: string; description?: string }): Promise<Fail | MyCorpView> {
    return this.op(charId, async (q, fx, now) => {
      const name = String(p?.name ?? '').trim();
      const ticker = String(p?.ticker ?? '').trim().toUpperCase();
      if ([...name].length < this.k.nameLength.min || [...name].length > this.k.nameLength.max) bail('INVALID_INPUT', { field: 'name' });
      if (ticker.length < this.k.tickerLength.min || ticker.length > this.k.tickerLength.max) bail('INVALID_INPUT', { field: 'ticker' });
      if (await R.memberOf(q, charId)) bail('INVALID_INPUT', { reason: 'inCorp' });
      const f = factionOf(this.game);
      const faction = await f.loyaltyOf(charId, q);
      if (!faction) bail('NO_PERMISSION', { reason: 'freeman' });
      if ((await f.rankOf(charId, q)) < this.k.minRank) bail('NO_PERMISSION', { reason: 'rank', need: this.k.minRank });
      const station = (await whereIs(q, charId)).docked;
      if (station == null) bail('NOT_DOCKED');
      if ((await this.allianceHooks.reservedLabel?.(q, name, ticker)) || await R.corpByName(q, name, ticker)) {
        bail('INVALID_INPUT', { reason: 'nameTaken' });
      }
      if ((await addBalance(q, 'character', charId, -this.k.createFee, 'S15', { type: 'corpCreate', id: charId }, now)) == null) bail('NOT_ENOUGH_MONEY', { need: this.k.createFee });
      const corp = await R.insertCorp(q, { name, ticker, faction: faction!, leaderId: charId, description: String(p?.description ?? '').slice(0, 500), at: now });
      await R.updateCorp(q, corp.id, { tax_rate: this.k.tax.default }, now);
      for (const r of this.k.roles) await R.insertRole(q, corp.id, r.name, r.permissions, r.key, now);
      for (const d of WALLET_DIVISIONS) await R.setWalletName(q, corp.id, d, WALLET_DIVISION_DEFAULT_NAME[d]);
      // 创建时在当前空间站开第一间办公室（首周免租）
      await R.insertOffice(q, corp.id, station!, now + WEEK_MS, now);
      await R.insertMember(q, charId, corp.id, [], now);
      await R.closeApplicationsOf(q, charId);
      fx.push(charId, 'wallet', 'corp');
      return this.myView(q, charId, now);
    });
  }

  // ———————————————— 申请、邀请 ————————————————

  /** 加入前的检查：同势力、不在军团、不在退出冷却、人数未满 */
  private async canJoin(q: Queryable, charId: number, corp: R.CorpRow, now: number): Promise<void> {
    if (await R.memberOf(q, charId)) bail('INVALID_INPUT', { reason: 'inCorp' });
    if ((await factionOf(this.game).loyaltyOf(charId, q)) !== corp.faction_key) bail('NO_PERMISSION', { reason: 'faction' });
    const left = await R.leftAt(q, charId, corp.id);
    if (left != null && now - left < this.k.rejoinCooldownS * 1000) bail('INVALID_INPUT', { reason: 'rejoinCooldown', until: left + this.k.rejoinCooldownS * 1000 });
    if ((await R.countMembers(q, corp.id)) >= this.k.memberMax) bail('INVALID_INPUT', { reason: 'full' });
  }

  private async join(q: Queryable, fx: Effects, charId: number, corp: R.CorpRow, now: number): Promise<void> {
    const recruit = (await R.rolesOf(q, corp.id)).find((r) => r.preset === 'recruit');
    await R.insertMember(q, charId, corp.id, recruit ? [Number(recruit.id)] : [], now);
    await R.closeApplicationsOf(q, charId);
    fx.push(charId, 'corp');
    fx.note(charId, 'normal', `已加入军团「${corp.name}」`);
    fx.after(() => void this.game.events.emit('corpChanged', { corpId: corp.id, charIds: [charId] }));
  }

  async apply(charId: number, p: { corpId: number; message?: string; withdraw?: boolean }): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const corp = await R.corpById(q, Number(p?.corpId), true);
      if (!corp || corp.disband_at != null) bail('INVALID_INPUT', { field: 'corpId' });
      if (p.withdraw) {
        for (const a of await R.openApplications(q, { charId }, now)) if (a.corp_id === corp!.id && a.kind === 'apply') await R.setApplicationStatus(q, a.id, 'withdrawn');
        return null;
      }
      await this.canJoin(q, charId, corp!, now);
      if (corp!.auto_accept) {
        await this.join(q, fx, charId, corp!, now);
        return null;
      }
      await R.insertApplication(q, {
        corp_id: corp!.id,
        character_id: charId,
        kind: 'apply',
        message: String(p.message ?? '').slice(0, 300),
        by_character_id: charId,
        created_at: now,
        expires_at: now + this.k.applicationExpireS * 1000,
      });
      fx.push(corp!.leader_id, 'corp');
      return null;
    });
  }

  async recruit(charId: number, p: CorpRecruitPayload): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      if (p?.kind === 'respond') {
        // 被邀请的人确认或拒绝
        const a = await R.applicationById(q, Number(p.applicationId));
        if (!a || a.character_id !== charId || a.kind !== 'invite' || a.status !== 'open' || a.expires_at <= now) bail('INVALID_INPUT', { field: 'applicationId' });
        await R.setApplicationStatus(q, a!.id, p.accept ? 'accepted' : 'declined');
        if (p.accept) {
          const corp = (await R.corpById(q, a!.corp_id, true))!;
          await this.canJoin(q, charId, corp, now);
          await this.join(q, fx, charId, corp, now);
        }
        return null;
      }
      const me = await this.me(q, charId, true);
      this.need(me.perms, 'member.recruit');
      if (p?.kind === 'invite') {
        const [t] = await q.query<{ id: number }>(`select id from character where name = $1`, [String(p.charName ?? '').trim()]);
        if (!t) bail('INVALID_INPUT', { field: 'charName' });
        await this.canJoin(q, Number(t!.id), me.corp, now);
        await R.insertApplication(q, { corp_id: me.corp.id, character_id: Number(t!.id), kind: 'invite', message: '', by_character_id: charId, created_at: now, expires_at: now + this.k.applicationExpireS * 1000 });
        fx.push(Number(t!.id), 'corp');
        fx.note(Number(t!.id), 'normal', `军团「${me.corp.name}」邀请你加入`);
        return null;
      }
      if (p?.kind === 'decide') {
        const a = await R.applicationById(q, Number(p.applicationId));
        if (!a || a.corp_id !== me.corp.id || a.kind !== 'apply' || a.status !== 'open' || a.expires_at <= now) bail('INVALID_INPUT', { field: 'applicationId' });
        await R.setApplicationStatus(q, a!.id, p.accept ? 'accepted' : 'rejected');
        if (p.accept) {
          await this.canJoin(q, a!.character_id, me.corp, now);
          await this.join(q, fx, a!.character_id, me.corp, now);
        }
        return null;
      }
      bail('INVALID_INPUT', { field: 'kind' });
      return null;
    });
  }

  // ———————————————— 成员与职位 ————————————————

  async memberAction(charId: number, p: CorpMemberActionPayload): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const me = await this.me(q, charId, true);
      if (p?.kind === 'succeedLeader') {
        const member = await R.memberOf(q, charId);
        if (!member || member.corp_id !== me.corp.id || !(await this.canSucceedLeader(q, member, me.corp, me.roles, now))) return bail('NO_PERMISSION', { reason: 'corpLeaderActive' });
        await R.updateCorp(q, me.corp.id, { leader_id: charId, leader_since: now }, now);
        const members = await R.membersOf(q, me.corp.id);
        const successor = members.find((m) => m.character_id === charId)?.name ?? '副军团长';
        for (const m of members) {
          fx.push(m.character_id, 'corp');
          fx.note(m.character_id, 'important', `${charId === m.character_id ? '你' : successor}已接任「${me.corp.name}」军团长`);
        }
        fx.after(() => void this.game.events.emit('corpChanged', { corpId: me.corp.id, charIds: [charId, me.corp.leader_id] }));
        return null;
      }
      if (p?.kind === 'leave') {
        if (me.leader) bail('INVALID_INPUT', { reason: 'leaderLeave' });
        await R.deleteMember(q, charId, me.corp.id, now);
        fx.push(charId, 'corp');
        fx.after(() => void this.game.events.emit('corpChanged', { corpId: me.corp.id, charIds: [charId] }));
        return null;
      }
      const target = await R.memberOf(q, Number((p as { charId?: number }).charId));
      if (!target || target.corp_id !== me.corp.id) bail('INVALID_INPUT', { field: 'charId' });
      const tPerms = this.permsOf(target!, me.corp, me.roles);
      if (p.kind === 'kick') {
        this.need(me.perms, 'member.kick');
        // 不能开除拥有同级或更多权限的人（8.2）
        if (target!.character_id === me.corp.leader_id || [...tPerms].every((x) => me.perms.has(x)) === false || (tPerms.size >= me.perms.size && !me.leader))
          bail('NO_PERMISSION', { reason: 'kickPeer' });
        await R.deleteMember(q, target!.character_id, me.corp.id, now);
        fx.push(target!.character_id, 'corp');
        fx.after(() => void this.game.events.emit('corpChanged', { corpId: me.corp.id, charIds: [target!.character_id] }));
        fx.note(target!.character_id, 'important', `你被移出了军团「${me.corp.name}」`);
        return null;
      }
      if (p.kind === 'setRoles') {
        this.need(me.perms, 'member.role');
        const ids = (p.roleIds ?? []).map(Number);
        for (const id of ids) {
          const r = me.roles.find((x) => Number(x.id) === id);
          if (!r) bail('INVALID_INPUT', { field: 'roleIds' });
          // 只能授予自己拥有的权限
          const perms = r!.permissions.includes('*') ? CORP_PERMISSIONS : (r!.permissions as CorpPermission[]);
          if (perms.some((x) => !me.perms.has(x))) bail('NO_PERMISSION', { reason: 'grantOwn' });
        }
        await R.setMemberRoles(q, target!.character_id, ids);
        fx.push(target!.character_id, 'corp');
        return null;
      }
      if (p.kind === 'transferLeader') {
        if (!me.leader) bail('NO_PERMISSION', { reason: 'leaderOnly' });
        await R.updateCorp(q, me.corp.id, { leader_id: target!.character_id, leader_since: now }, now);
        fx.push(target!.character_id, 'corp');
        return null;
      }
      bail('INVALID_INPUT', { field: 'kind' });
      return null;
    });
  }

  async roleEdit(charId: number, p: CorpRoleEditPayload): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const me = await this.me(q, charId, true);
      if (!me.leader) bail('NO_PERMISSION', { reason: 'leaderOnly' });
      const valid = (list: unknown) => Array.isArray(list) && list.every((x) => (CORP_PERMISSIONS as readonly string[]).includes(String(x)));
      if (p?.kind === 'create') {
        if (!String(p.name ?? '').trim() || !valid(p.permissions)) bail('INVALID_INPUT', { field: 'permissions' });
        await R.insertRole(q, me.corp.id, String(p.name).trim().slice(0, 16), p.permissions, null, now);
      } else if (p?.kind === 'update') {
        const r = me.roles.find((x) => Number(x.id) === Number(p.roleId));
        if (!r || (p.permissions && !valid(p.permissions))) bail('INVALID_INPUT', { field: 'roleId' });
        await R.updateRole(q, r!.id, String(p.name ?? r!.name).trim().slice(0, 16), p.permissions ?? r!.permissions, now);
      } else if (p?.kind === 'delete') {
        const r = me.roles.find((x) => Number(x.id) === Number(p.roleId));
        if (!r) bail('INVALID_INPUT', { field: 'roleId' });
        await R.deleteRole(q, r!.id);
        for (const m of await R.membersOf(q, me.corp.id)) if (m.role_ids.includes(Number(r!.id))) await R.setMemberRoles(q, m.character_id, m.role_ids.filter((x) => x !== Number(r!.id)));
      } else bail('INVALID_INPUT', { field: 'kind' });
      fx.push(charId, 'corp');
      return null;
    });
  }

  // ———————————————— 钱包、税、贡献池 ————————————————

  async walletTransfer(charId: number, p: CorpWalletTransferPayload): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const me = await this.me(q, charId, true);
      const amount = Number(p?.amount);
      if (!isInt(amount) || amount <= 0) bail('INVALID_INPUT', { field: 'amount' });
      const div = (d: unknown) => {
        if (!WALLET_DIVISIONS.includes(Number(d) as WalletDivision)) bail('INVALID_INPUT', { field: 'division' });
        return Number(d) as WalletDivision;
      };
      if (p.kind === 'deposit') {
        const d = div(p.division);
        const ref = { type: 'corp', id: await R.insertTransfer(q, { corpId: me.corp.id, charId, kind: 'deposit', from: null, to: d, amount, at: now }) };
        if ((await addBalance(q, 'character', charId, -amount, 'T', ref, now)) == null) bail('NOT_ENOUGH_MONEY', { need: amount });
        await addBalance(q, 'corp', me.corp.id, amount, 'T', ref, now, d);
      } else if (p.kind === 'withdraw') {
        const d = div(p.division);
        this.need(me.perms, `wallet.take.${d}`);
        const ref = { type: 'corp', id: await R.insertTransfer(q, { corpId: me.corp.id, charId, kind: 'withdraw', from: d, to: null, amount, at: now }) };
        if ((await addBalance(q, 'corp', me.corp.id, -amount, 'T', ref, now, d)) == null) bail('NOT_ENOUGH_MONEY', { need: amount });
        await addBalance(q, 'character', charId, amount, 'T', ref, now);
      } else if (p.kind === 'move') {
        const a = div(p.from);
        const b = div(p.to);
        if (a === b) bail('INVALID_INPUT', { field: 'to' });
        this.need(me.perms, `wallet.take.${a}`);
        this.need(me.perms, `wallet.take.${b}`);
        const ref = { type: 'corp', id: await R.insertTransfer(q, { corpId: me.corp.id, charId, kind: 'move', from: a, to: b, amount, at: now }) };
        if ((await addBalance(q, 'corp', me.corp.id, -amount, 'T', ref, now, a)) == null) bail('NOT_ENOUGH_MONEY', { need: amount });
        await addBalance(q, 'corp', me.corp.id, amount, 'T', ref, now, b);
      } else bail('INVALID_INPUT', { field: 'kind' });
      fx.push(charId, 'wallet', 'corp');
      return null;
    });
  }

  /**
   * 成员税（8.4）：成员获得的 NPC 赏金和任务游戏币按税率转入主账户（在发钱的事务里调用，返回扣走的金额）。
   */
  async taxIncome(q: Queryable, charId: number, amount: number, now: number): Promise<number> {
    const m = await R.memberOf(q, charId);
    if (!m || amount <= 0) return 0;
    const corp = await R.corpById(q, m.corp_id);
    if (!corp || corp.tax_rate <= 0) return 0;
    const tax = Math.floor(amount * corp.tax_rate);
    if (tax <= 0) return 0;
    const share = await this.allianceHooks.taxShare?.(q, corp.id, tax, now);
    const corpWallet = { ownerType: 'corp', ownerId: corp.id } as const;
    const allianceWallet = share ? { ownerType: 'alliance', ownerId: share.allianceId } as const : null;
    if (allianceWallet) await lockWallets(q, [allianceWallet, corpWallet, { ownerType: 'character', ownerId: charId }]);
    const ref = { type: 'corp', id: await R.insertTransfer(q, { corpId: corp.id, charId, kind: 'tax', from: null, to: 1, amount: tax, at: now }) };
    if ((await addBalance(q, 'character', charId, -tax, 'T', ref, now)) == null) return 0;
    await addBalance(q, 'corp', corp.id, tax, 'T', ref, now, 1);
    if (share && allianceWallet && !(await moveMoney(q, corpWallet, allianceWallet, share.amount, { type: 'allianceTax', id: share.allianceId }, now))) {
      throw new Error(`联盟 ${share.allianceId} 的税收未能入账`);
    }
    return tax;
  }

  /** 贡献池转入（只进不出；个人累计贡献、爵位不变） */
  async poolTransfer(charId: number, amount: number): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const me = await this.me(q, charId, true);
      if (!isInt(amount) || amount <= 0) bail('INVALID_INPUT', { field: 'amount' });
      await this.moveToPool(q, charId, me.corp, amount, now);
      fx.push(charId, 'faction', 'corp');
      return null;
    });
  }

  private async moveToPool(q: Queryable, charId: number, corp: R.CorpRow, amount: number, now: number): Promise<void> {
    const ref = { type: 'corpPool', id: corp.id };
    if (!(await factionOf(this.game).spendAvailable(q, charId, amount, 'pool', ref))) bail('INVALID_INPUT', { reason: 'notEnoughContribution', need: amount });
    await addContribution(q, { ownerType: 'corpPool', ownerId: corp.id, faction: corp.faction_key, deltaCumulative: amount, deltaAvailable: amount, source: 'pool', ref: { type: 'character', id: charId }, at: now });
    await R.addPoolContributed(q, charId, amount);
  }

  /** 贡献税（8.4）：成员获得可用贡献后按比例转入贡献池（在发贡献的事务里调用） */
  async taxContribution(q: Queryable, charId: number, gained: number, now: number): Promise<void> {
    const m = await R.memberOf(q, charId);
    if (!m || gained <= 0) return;
    const corp = await R.corpById(q, m.corp_id);
    if (!corp || corp.contribution_tax_rate <= 0) return;
    const tax = Math.floor(gained * corp.contribution_tax_rate);
    if (tax > 0) await this.moveToPool(q, charId, corp, tax, now);
  }

  private async poolBalance(q: Queryable, corpId: number): Promise<number> {
    const [r] = await q.query<{ available: number }>(`select available from contribution_account where owner_type = 'corpPool' and owner_id = $1`, [corpId]);
    return Number(r?.available ?? 0);
  }

  // ———————————————— 设置、办公室 ————————————————

  async settings(charId: number, p: CorpSettingsPayload & { openOffice?: boolean }): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const me = await this.me(q, charId, true);
      const patch: Parameters<typeof R.updateCorp>[2] = {};
      const leaderish = me.leader || me.perms.has('comm.announce');
      if (p.description != null || p.tags != null || p.activeHours != null || p.recruiting != null || p.autoAccept != null) {
        if (!leaderish && !me.perms.has('member.recruit')) bail('NO_PERMISSION', { permission: 'member.recruit' });
        if (p.description != null) patch.description = String(p.description).slice(0, 500);
        if (p.tags != null) patch.tags = (p.tags as CorpTag[]).filter((t) => ['combat', 'industry', 'exploration', 'trade', 'nation'].includes(t));
        if (p.activeHours != null) patch.active_hours = String(p.activeHours).slice(0, 40);
        if (p.recruiting != null) patch.recruiting = !!p.recruiting;
        if (p.autoAccept != null) patch.auto_accept = !!p.autoAccept;
      }
      if (p.taxRate != null || p.contributionTaxRate != null) {
        this.need(me.perms, 'wallet.tax');
        if (p.taxRate != null) {
          if (!(p.taxRate >= 0 && p.taxRate <= this.k.tax.max)) bail('INVALID_INPUT', { field: 'taxRate', max: this.k.tax.max });
          patch.tax_rate = p.taxRate;
        }
        if (p.contributionTaxRate != null) {
          if (!(p.contributionTaxRate >= 0 && p.contributionTaxRate <= this.k.tax.contributionMax)) bail('INVALID_INPUT', { field: 'contributionTaxRate', max: this.k.tax.contributionMax });
          patch.contribution_tax_rate = p.contributionTaxRate;
        }
      }
      if (p.walletNames) {
        if (!me.leader) bail('NO_PERMISSION', { reason: 'leaderOnly' });
        for (const [d, n] of Object.entries(p.walletNames)) if (WALLET_DIVISIONS.includes(Number(d) as WalletDivision) && n) await R.setWalletName(q, me.corp.id, Number(d), String(n).slice(0, 12));
      }
      if (p.hangarNames) {
        if (!me.leader) bail('NO_PERMISSION', { reason: 'leaderOnly' });
        const names = [...me.corp.hangar_names];
        for (const [d, n] of Object.entries(p.hangarNames)) if (HANGAR_DIVISIONS.includes(Number(d) as HangarDivision) && n) names[Number(d) - 1] = String(n).slice(0, 12);
        patch.hangar_names = names;
      }
      if (p.openOffice) {
        // 在当前空间站开办公室：付第一周租金（建设分部优先，主账户兜底）
        if (!me.leader && !me.perms.has('structure.manage')) bail('NO_PERMISSION', { reason: 'leaderOnly' });
        const st = (await whereIs(q, charId)).docked;
        if (st == null) bail('NOT_DOCKED');
        if (await R.officeAt(q, me.corp.id, st!)) bail('INVALID_INPUT', { reason: 'officeExists' });
        if (this.officeHooks.check) await this.officeHooks.check(q, st!);
        if (!(await this.payRent(q, me.corp.id, now, st!))) bail('NOT_ENOUGH_MONEY', { need: this.k.officeRentPerWeek });
        await R.insertOffice(q, me.corp.id, st!, now + WEEK_MS, now);
      }
      await R.updateCorp(q, me.corp.id, patch, now);
      fx.push(charId, 'corp');
      return null;
    });
  }

  /** 付一周办公室租金（S15）：建设分部优先，不够用主账户 */
  private async payRent(q: Queryable, corpId: number, now: number, stationId?: number): Promise<boolean> {
    const custom = stationId != null && this.officeHooks.rent ? await this.officeHooks.rent(q, corpId, stationId, now) : null;
    if (custom != null) return custom;
    const rent = this.k.officeRentPerWeek;
    for (const d of [3, 1]) if ((await addBalance(q, 'corp', corpId, -rent, 'S15', { type: 'corpOffice', id: corpId }, now, d)) != null) return true;
    return false;
  }

  /** 每天检查：到期的办公室续租（付不起就记欠租，仓库照常保留，工程决定 11）；到期的解散执行 */
  async daily(): Promise<void> {
    await this.game.db.query('delete from corp_hangar_log where at < $1', [this.game.now() - this.k.hangarLogDays * DAY_MS]);
    const now = this.game.now();
    for (const o of await R.officesDue(this.game.db, now)) {
      await this.game.db.tx(async (q) => {
        if (await this.payRent(q, o.corp_id, now, Number(o.station_id))) await R.setOfficeRent(q, o.id, Math.max(o.rent_paid_until, now) + WEEK_MS, now);
      });
    }
    await this.disbandDue();
  }

  // ———————————————— 仓库 ————————————————

  /** 在办公室所在空间站存入军团仓库第 N 分区（所有成员可存）/ 取到个人机库（hangar.take.N） */
  async hangarMove(charId: number, p: CorpHangarMovePayload): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const me = await this.me(q, charId);
      const station = (await whereIs(q, charId)).docked;
      if (station == null) bail('NOT_DOCKED');
      const qty = Number(p?.quantity);
      if (!isInt(qty) || qty <= 0) bail('INVALID_INPUT', { field: 'quantity' });
      if (p.to === 'corp') {
        const d = Number(p.division) as HangarDivision;
        const divId = HANGAR_DIVISIONS.includes(d) ? await R.hangarDivisionId(q, me.corp.id, station!, d) : null;
        if (divId == null) bail('INVALID_INPUT', { reason: 'noOffice' });
        const [it] = await q.query<ItemRow>(`select * from item where id = $1 and owner_id = $2 and location_type = 'hangar' and location_id = $3 for update`, [Number(p.itemId), charId, station]);
        if (!it || it.quantity < qty || it.bound) bail('INVALID_INPUT', { field: 'itemId' });
        await this.game.assets.putInCorpHangar(q, it!, qty, me.corp.id, divId!, 'CORP_HANGAR');
        await R.insertHangarLog(q, { corpId: me.corp.id, stationId: station!, division: d, charId, typeKey: it!.type_key, quantity: qty, direction: 'in', at: now });
      } else {
        const [it] = await q.query<ItemRow & { division: number }>(
          `select i.*, d.division from item i join corp_hangar_division d on d.id = i.location_id
           where i.id = $1 and i.location_type = 'corpHangar' and d.corp_id = $2 and d.station_id = $3 for update of i`,
          [Number(p.itemId), me.corp.id, station],
        );
        if (!it || it.quantity < qty) bail('INVALID_INPUT', { field: 'itemId' });
        this.need(me.perms, `hangar.take.${Number(it!.division) as HangarDivision}`);
        await this.game.assets.releaseFromEscrow(q, it!, qty, { kind: 'hangar', stationId: station! }, charId, 'CORP_HANGAR');
        await R.insertHangarLog(q, { corpId: me.corp.id, stationId: station!, division: Number(it!.division), charId, typeKey: it!.type_key, quantity: qty, direction: 'out', at: now });
      }
      fx.push(charId, 'inventory', 'corp');
      return null;
    });
  }

  /** 工业可托管当前成员拥有取用权的分区。开工时锁住军团，防止与军团清算交错。 */
  async industryHangars(q: Queryable, charId: number, lock = false): Promise<{ id: number; station_id: number; division: number; corpId: number; corpName: string }[]> {
    const member = await R.memberOf(q, charId);
    if (!member) return [];
    const corp = await R.corpById(q, member.corp_id, lock);
    if (!corp || corp.disbanded_at != null || corp.disband_at != null) return [];
    const roles = await R.rolesOf(q, corp.id);
    const permissions = this.permsOf(member, corp, roles);
    return (await R.allHangarDivisions(q, corp.id)).filter((slot) => permissions.has(`hangar.take.${slot.division as HangarDivision}`))
      .map((slot) => ({ ...slot, corpId: corp.id, corpName: corp.name }));
  }

  private async hangarItems(q: Queryable, corpId: number, stationId: number, perms: Set<CorpPermission>): Promise<CorpHangarItem[]> {
    const rows = await q.query<{ id: number; type_key: string; quantity: number; division: number }>(
      `select i.id, i.type_key, i.quantity, d.division from item i join corp_hangar_division d on d.id = i.location_id
       where i.location_type = 'corpHangar' and d.corp_id = $1 and d.station_id = $2 order by d.division, i.id`,
      [corpId, stationId],
    );
    return rows
      .filter((r) => perms.has(`hangar.view.${Number(r.division) as HangarDivision}`))
      .map((r) => ({ id: Number(r.id), typeKey: r.type_key, quantity: Number(r.quantity), division: Number(r.division) as HangarDivision }));
  }

  // ———————————————— 解散 ————————————————

  async disband(charId: number, cancel: boolean): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const me = await this.me(q, charId, true);
      if (!me.leader) bail('NO_PERMISSION', { reason: 'leaderOnly' });
      if (!cancel && this.dissolveHooks.blocker) {
        const why = await this.dissolveHooks.blocker(q, me.corp.id);
        if (why) bail('INVALID_INPUT', { reason: why });
      }
      await R.updateCorp(q, me.corp.id, { disband_at: cancel ? null : now + this.k.disbandCooldownS * 1000 }, now);
      for (const m of await R.membersOf(q, me.corp.id)) {
        fx.push(m.character_id, 'corp');
        if (!cancel && m.character_id !== charId) fx.note(m.character_id, 'important', `军团「${me.corp.name}」将在 24 小时后解散`);
      }
      return null;
    });
  }

  /**
   * 冷静期满：封地全部收回进下一批拍品（M5）、钱包余额转给军团长、仓库物品原地转入军团长机库、贡献池清空、成员回到预备役。
   * 执行时仍有进行中的出价或玩家建筑（军团长离开势力的强制解散、冷静期里新出价或部署）：推迟 1 小时再试，并通知军团长。
   */
  async disbandDue(): Promise<number> {
    const due = await R.corpsDueDisband(this.game.db, this.game.now());
    for (const c of due) {
      const fx = new Effects();
      const post: { fn?: (() => void) | void } = {};
      await this.game.db.tx(async (q) => {
        const now = this.game.now();
        const corp = await R.corpById(q, c.id, true);
        if (!corp) return;
        const why = this.dissolveHooks.blocker ? await this.dissolveHooks.blocker(q, corp.id) : null;
        if (why) {
          await R.updateCorp(q, corp.id, { disband_at: now + DISBAND_RETRY_MS }, now);
          const text = why === 'hasStructures' ? '还有玩家建筑（先拆除或转让给其他军团）' : '还有进行中的封地竞拍出价';
          fx.note(corp.leader_id, 'important', `军团「${corp.name}」${text}，解散推迟 1 小时`);
          fx.push(corp.leader_id, 'corp');
          return;
        }
        await this.allianceHooks.onDissolve?.(q, fx, corp.id, now);
        if (this.dissolveHooks.onDissolve) post.fn = await this.dissolveHooks.onDissolve(q, corp.id);
        for (const d of WALLET_DIVISIONS) {
          const bal = await balanceOf(q, 'corp', corp.id, d);
          if (bal <= 0) continue;
          const ref = { type: 'corp', id: await R.insertTransfer(q, { corpId: corp.id, charId: corp.leader_id, kind: 'disband', from: d, to: null, amount: bal, at: now }) };
          await addBalance(q, 'corp', corp.id, -bal, 'T', ref, now, d);
          await addBalance(q, 'character', corp.leader_id, bal, 'T', ref, now);
        }
        for (const div of await R.allHangarDivisions(q, corp.id)) {
          const items = await q.query<ItemRow>(`select * from item where location_type = 'corpHangar' and location_id = $1 for update`, [div.id]);
          for (const it of items) {
            await this.game.assets.releaseFromEscrow(q, it, it.quantity, { kind: 'hangar', stationId: Number(div.station_id) }, corp.leader_id, 'CORP_DISBAND');
          }
        }
        const pool = await this.poolBalance(q, corp.id);
        if (pool > 0) await addContribution(q, { ownerType: 'corpPool', ownerId: corp.id, faction: corp.faction_key, deltaCumulative: 0, deltaAvailable: -pool, source: 'penalty', at: now });
        for (const m of await R.membersOf(q, corp.id)) {
          await R.deleteMember(q, m.character_id, corp.id, now);
          fx.push(m.character_id, 'corp', 'wallet', 'inventory');
          fx.note(m.character_id, 'important', `军团「${corp.name}」已解散`);
        }
        await R.updateCorp(q, corp.id, { disbanded_at: now }, now);
      });
      fx.flush(this.game);
      if (post.fn) post.fn();
    }
    return due.length;
  }

  /** 离开势力（转投、退籍）时自动退团；军团长离开时军团进入解散冷静期 */
  async onLoyaltyChanged(charId: number): Promise<void> {
    await this.op(charId, async (q, fx, now) => {
      const m = await R.memberOf(q, charId);
      if (!m) return null;
      const corp = await R.corpById(q, m.corp_id, true);
      if (!corp) return null;
      if (corp.leader_id === charId) await R.updateCorp(q, corp.id, { disband_at: now }, now);
      else await R.deleteMember(q, charId, corp.id, now);
      fx.push(charId, 'corp');
      return null;
    });
    await this.disbandDue();
  }

  // ———————————————— 查询 ————————————————

  private corpView(q: Queryable, corp: R.CorpRow, perms: Set<CorpPermission>, members: number, leaderName: string): Promise<CorpView> {
    return (async () => {
      const names = await R.walletNames(q, corp.id);
      const canView = perms.has('wallet.view');
      const walletDivisions: CorpView['walletDivisions'] = [];
      for (const division of WALLET_DIVISIONS) {
        walletDivisions.push({
          division,
          name: names[division] ?? WALLET_DIVISION_DEFAULT_NAME[division],
          balance: canView ? await balanceOf(q, 'corp', corp.id, division) : null,
        });
      }
      return {
        id: corp.id,
        name: corp.name,
        ticker: corp.ticker,
        faction: corp.faction_key as FactionKey,
        leaderId: corp.leader_id,
        leaderName,
        memberCount: members,
        memberMax: this.k.memberMax,
        description: corp.description,
        tags: corp.tags as CorpTag[],
        activeHours: corp.active_hours,
        taxRate: corp.tax_rate,
        contributionTaxRate: corp.contribution_tax_rate,
        autoAccept: corp.auto_accept,
        recruiting: corp.recruiting,
        createdAt: corp.created_at,
        disbandAt: corp.disband_at,
        walletDivisions,
        hangarDivisions: HANGAR_DIVISIONS.map((d) => ({ division: d, name: corp.hangar_names[d - 1] ?? HANGAR_DIVISION_DEFAULT_NAME[d] })),
        offices: (await R.officesOf(q, corp.id)).map((o) => ({ stationId: Number(o.station_id), rentPaidUntil: Number(o.rent_paid_until) })),
        pool: perms.has('pool.view') ? await this.poolBalance(q, corp.id) : null,
      };
    })();
  }

  private appView(a: R.ApplicationRow & { corp_name: string; char_name: string }): CorpApplicationView {
    return { id: a.id, kind: a.kind, corpId: a.corp_id, corpName: a.corp_name, charId: a.character_id, charName: a.char_name, message: a.message, createdAt: a.created_at, expiresAt: a.expires_at };
  }

  async myView(q: Queryable, charId: number, now: number): Promise<MyCorpView> {
    const m = await R.memberOf(q, charId);
    const invites = (await R.openApplications(q, { charId }, now)).filter((a) => a.kind === 'invite').map((a) => this.appView(a));
    if (!m) return { corp: null, roles: [], myRoleIds: [], myPermissions: [], isLeader: false, invites, applications: [] };
    const corp = (await R.corpById(q, m.corp_id))!;
    const roles = await R.rolesOf(q, corp.id);
    const perms = this.permsOf(m, corp, roles);
    const [leader] = await q.query<{ name: string }>(`select name from character where id = $1`, [corp.leader_id]);
    return {
      corp: await this.corpView(q, corp, perms, await R.countMembers(q, corp.id), leader?.name ?? ''),
      roles: roles.map((r) => ({ id: Number(r.id), name: r.name, permissions: (r.permissions.includes('*') ? [...CORP_PERMISSIONS] : r.permissions) as CorpPermission[], preset: r.preset })),
      myRoleIds: m.role_ids,
      myPermissions: [...perms],
      isLeader: corp.leader_id === charId,
      canSucceedLeader: await this.canSucceedLeader(q, m, corp, roles, now),
      invites,
      applications: perms.has('member.recruit') ? (await R.openApplications(q, { corpId: corp.id }, now)).filter((a) => a.kind === 'apply').map((a) => this.appView(a)) : [],
    };
  }

  async query(charId: number, p: { kind: string; corpId?: number; faction?: FactionKey; tag?: CorpTag; division?: number; stationId?: number; beforeId?: number }): Promise<Fail | unknown> {
    const q = this.game.db;
    const now = this.game.now();
    try {
      switch (p?.kind) {
        case 'mine':
          return await this.myView(q, charId, now);
        case 'directory': {
          const list = await R.directory(q, p.faction);
          return list
            .filter((c) => !p.tag || c.tags.includes(p.tag))
            .map<CorpDirectoryEntry>((c) => ({ id: c.id, name: c.name, ticker: c.ticker, faction: c.faction_key as FactionKey, memberCount: c.members, tags: c.tags as CorpTag[], description: c.description, activeHours: c.active_hours }));
        }
        case 'info': {
          const c = await R.corpById(q, Number(p.corpId));
          if (!c) return { code: 'INVALID_INPUT', params: { field: 'corpId' } };
          const [leader] = await q.query<{ name: string }>(`select name from character where id = $1`, [c.leader_id]);
          return await this.corpView(q, c, new Set(), await R.countMembers(q, c.id), leader?.name ?? '');
        }
        case 'members': {
          const me = await this.me(q, charId);
          return (await R.membersOf(q, me.corp.id)).map<CorpMemberView>((m) => ({
            charId: m.character_id,
            name: m.name,
            roleIds: m.role_ids,
            joinedAt: m.joined_at,
            isLeader: m.character_id === me.corp.leader_id,
            poolContributed: Number(m.pool_contributed),
          }));
        }
        case 'applications': {
          const me = await this.me(q, charId);
          this.need(me.perms, 'member.recruit');
          return (await R.openApplications(q, { corpId: me.corp.id }, now)).map((a) => this.appView(a));
        }
        case 'wallet': {
          const me = await this.me(q, charId);
          this.need(me.perms, 'wallet.view');
          const d = Number(p.division ?? 1);
          const rows = await q.query<{ id: number; amount: number; balance_after: number; code: string; ref_type: string | null; ref_id: number | null; at: number }>(
            `select id, amount, balance_after, code, ref_type, ref_id, at from wallet_ledger
              where wallet_key = $1 and at >= $2 and ($3::bigint is null or id < $3) order by id desc limit 50`,
            [walletKeyOf('corp', me.corp.id, d), now - this.k.walletLogDays * DAY_MS, p.beforeId ?? null],
          );
          return rows.map<CorpWalletLedgerEntry>((r) => ({ id: Number(r.id), division: d as WalletDivision, amount: Number(r.amount), balanceAfter: Number(r.balance_after), code: r.code, refType: r.ref_type, refId: r.ref_id, actorId: null, at: Number(r.at) }));
        }
        case 'hangar': {
          const me = await this.me(q, charId);
          return await this.hangarItems(q, me.corp.id, Number(p.stationId), me.perms);
        }
        case 'hangarLog': {
          const me = await this.me(q, charId);
          const divisions = HANGAR_DIVISIONS.filter((d) => me.perms.has(`hangar.view.${d}`));
          if (!divisions.length) return { code: 'NO_PERMISSION' };
          return await R.hangarLog(q, me.corp.id, Number(p.stationId), p.beforeId ?? null, divisions, now - this.k.hangarLogDays * DAY_MS);
        }
      }
      return { code: 'INVALID_INPUT', params: { field: 'kind' } };
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }
}
