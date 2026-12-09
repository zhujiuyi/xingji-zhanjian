import {
  DELEGATION_DURATIONS_MS,
  DELEGATION_PRESETS,
  type Delegation,
  type DelegationGrantPayload,
  type DelegationOverview,
  type DelegationPermission,
  type StrategicOrderKind,
} from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { TurretRules } from '@xj/shared/structure/types';
import type { GameServer } from '../game';
import { siegeOf } from '../siege/index';
import { structurePermsOf, structuresOf } from '../structure/index';
import { controlOf } from '../territory/control';
import { territoryOf } from '../territory/index';
import { factionRoleOf } from './supplyService';
import {
  activeDelegations,
  characterIdByName,
  delegationById,
  delegationLogOf,
  deleteDelegation,
  insertDelegation,
  insertDelegationLog,
  namesOf,
  pruneDelegations,
  type DelegationRow,
} from './delegationRepo';
import type { FleetRow } from './fleetRepo';

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
/** 防御类指令（11.3“防御指令”）；其余算进攻 */
const DEFENSE_KINDS: StrategicOrderKind[] = ['move', 'garrison', 'patrol', 'retreat', 'scout', 'follow', 'escort'];

/**
 * 授权（M3 任务 8，《宇宙结构与社交设计》第 11 章的 M3 子集）：按预设模板（观察员、守备官、全权指挥）授权指定舰队或全部舰队，
 * 截止 8 小时 / 24 小时 / 7 天 / 直到撤销，可设“仅在授权人离线时生效”；舰队可锁成“仅本人指挥”。
 * 授权不能转移资产、遣散舰队或解雇 NPC、修改授权本身（11.4）——这些操作都只认所有者。
 * M3 没有联系人和外交：授权由授权人单方面发起即生效，被授权人可以随时放弃（工程决定 25）。
 * 有效授权缓存在内存里，每次增删同步。
 */
export class DelegationService {
  private rows: DelegationRow[] = [];
  /** 授权前提（M4 任务 13，社交模块登记）：同军团，或双方互标友好；不登记时不检查（M3 口径） */
  relationOk: ((a: number, b: number) => Promise<boolean>) | null = null;

  constructor(private readonly game: GameServer) {}

  async load(): Promise<void> {
    await pruneDelegations(this.game.db, this.game.now());
    this.rows = await activeDelegations(this.game.db, this.game.now());
  }

  private online(charId: number): boolean {
    return this.game.sessions.has(charId);
  }

  /** 当前生效的授权（没过期；“仅离线时生效”的要求授权人不在线）。 */
  private effective(): DelegationRow[] {
    const now = this.game.now();
    return this.rows.filter((r) => (r.expires_at == null || r.expires_at > now) && (!r.only_offline || !this.online(r.grantor_id)));
  }

  /** 被授权人 by 对所有者 owner 的某支舰队（fleet 为空 = 不限舰队）有没有某项权限。 */
  allowed(by: number, owner: number, perm: DelegationPermission, fleet?: Pick<FleetRow, 'id' | 'owner_only'>): boolean {
    if (by === owner) return true;
    if (fleet?.owner_only) return false;
    return this.effective().some((r) => r.grantor_id === owner && r.grantee_id === by && r.permissions.includes(perm) && (!fleet || r.fleet_ids.length === 0 || r.fleet_ids.includes(fleet.id)));
  }

  /** 战略指令的权限：防御类要“防御指令”，进攻要“进攻指令”。 */
  canOrder(by: number, f: FleetRow, kind?: StrategicOrderKind): boolean {
    if (by === f.owner_id) return true;
    return this.allowed(by, f.owner_id, kind && !DEFENSE_KINDS.includes(kind) ? 'attack' : 'defense', f);
  }

  /** 给 viewer 共享视野的授权人（11.3“共享视野”）。 */
  visionFrom(viewer: number): number[] {
    return [...new Set(this.effective().filter((r) => r.grantee_id === viewer && r.permissions.includes('vision')).map((r) => r.grantor_id))];
  }

  async grant(charId: number, p: DelegationGrantPayload): Promise<Fail | Delegation> {
    if (typeof p?.granteeName !== 'string' || !p.granteeName) return { code: 'INVALID_INPUT', params: { field: 'granteeName' } };
    if (!(p.preset in DELEGATION_PRESETS)) return { code: 'INVALID_INPUT', params: { field: 'preset' } };
    if (p.durationMs != null && !(DELEGATION_DURATIONS_MS as readonly number[]).includes(p.durationMs)) return { code: 'INVALID_INPUT', params: { field: 'durationMs' } };
    const fleetIds = p.fleetIds ?? [];
    if (!Array.isArray(fleetIds) || !fleetIds.every(isInt)) return { code: 'INVALID_INPUT', params: { field: 'fleetIds' } };
    const q = this.game.db;
    const granteeId = await characterIdByName(q, p.granteeName);
    if (granteeId == null || granteeId === charId) return { code: 'INVALID_INPUT', params: { field: 'granteeName' } };
    if (this.relationOk && !(await this.relationOk(charId, granteeId))) return { code: 'NO_PERMISSION', params: { reason: 'notFriendly' } };
    if (fleetIds.length) {
      const own = await q.query<{ id: number }>(`select id from fleet where owner_id = $1 and id = any($2)`, [charId, fleetIds]);
      if (own.length !== fleetIds.length) return { code: 'INVALID_INPUT', params: { field: 'fleetIds' } };
    }
    const now = this.game.now();
    const row = await insertDelegation(q, {
      grantorId: charId,
      granteeId,
      fleetIds,
      permissions: DELEGATION_PRESETS[p.preset],
      preset: p.preset,
      onlyOffline: !!p.onlyOffline,
      expiresAt: p.durationMs != null ? now + p.durationMs : null,
      at: now,
    });
    this.rows.push(row);
    const names = await namesOf(q, [charId, granteeId]);
    this.game.notify(granteeId, 'important', `${names.get(charId)} 把舰队托管给了你（${presetName(p.preset)}）`);
    this.game.push(granteeId, ['military']);
    this.game.push(charId, ['military']);
    return this.view(row, names);
  }

  /**
   * 建筑操作（M5 任务 13，11.3）：被授权人替授权人设置炮台交战规则。授权人要对该建筑的业主军团有 structure.manage
   * （军团长或职位权限）；本人有 structure.manage 时直接改。授权对建筑不限舰队范围。改动记日志并通知授权人。
   */
  async setStructureRules(by: number, structureId: number, rules: Partial<TurretRules>): Promise<Fail | null> {
    if (!isInt(structureId)) return { code: 'INVALID_INPUT', params: { field: 'structureId' } };
    if (!rules || typeof rules !== 'object') return { code: 'INVALID_INPUT', params: { field: 'turretRules' } };
    const svc = structuresOf(this.game);
    const row = svc.cache.get(structureId);
    if (!row) return { code: 'INVALID_INPUT', params: { field: 'structureId' } };
    const canManage = async (charId: number) => {
      const p = await structurePermsOf(this.game.db, charId);
      return !!p && p.corpId === row.owner_corp_id && p.manage;
    };
    let owner: number | null = null;
    if (await canManage(by)) owner = by;
    else {
      const grantors = [...new Set(this.effective().filter((r) => r.grantee_id === by && r.permissions.includes('structure')).map((r) => r.grantor_id))];
      for (const g of grantors) {
        if (await canManage(g)) {
          owner = g;
          break;
        }
      }
    }
    if (owner == null) return { code: 'NO_PERMISSION', params: { reason: 'structure' } };
    const r = await svc.setTurretRules(structureId, rules);
    if (r) return r;
    await this.record(by, owner, null, `修改了建筑「${row.settings.name || row.type_key}」的炮台交战规则`);
    return null;
  }

  /** 能替 by 做“建筑操作”的人：本人能做就是本人，否则是给了 by“建筑操作”授权、且自己能做的授权人 */
  private async structureOwner(by: number, can: (charId: number) => Promise<boolean>): Promise<number | null> {
    if (await can(by)) return by;
    for (const g of new Set(this.effective().filter((r) => r.grantee_id === by && r.permissions.includes('structure')).map((r) => r.grantor_id))) if (await can(g)) return g;
    return null;
  }

  /**
   * 开关行星护盾（M6 任务 11，11.3“建筑操作”）：星球归玩家势力控制时，领袖、军务、军需可以开关；星球封给了军团时，
   * 该军团有 structure.manage 的成员也可以；被授权人凭“建筑操作”授权替他们操作（记日志并通知授权人）。
   */
  async setPlanetShield(by: number, planetId: number, off: boolean): Promise<Fail | null> {
    if (!isInt(planetId) || !this.game.map.planets[planetId]) return { code: 'INVALID_INPUT', params: { field: 'planetId' } };
    if (typeof off !== 'boolean') return { code: 'INVALID_INPUT', params: { field: 'off' } };
    const q = this.game.db;
    const can = async (charId: number) => {
      const role = await factionRoleOf(this.game, q, charId);
      if (role && controlOf(this.game).planetController(planetId) === `pf:${role.factionId}` && (role.leader || role.posts.includes('military') || role.posts.includes('quartermaster'))) return true;
      const dh = await territoryOf(this.game).fiefs.directHolderOfPlanet(q, planetId);
      if (dh?.holder.type !== 'corp') return false;
      const p = await structurePermsOf(q, charId);
      return !!p && p.corpId === dh.holder.id && p.manage;
    };
    const owner = await this.structureOwner(by, can);
    if (owner == null) return { code: 'NO_PERMISSION', params: { reason: 'structure' } };
    if (!(await siegeOf(this.game).setShieldOff(planetId, off))) return { code: 'INVALID_INPUT', params: { field: 'planetId', reason: 'noShield' } };
    await this.record(by, owner, null, `${off ? '关闭' : '开启'}了星球「${this.game.map.planets[planetId].name}」的行星护盾`);
    return null;
  }

  /** 授权人撤销或被授权人放弃：立即生效（11.5）。 */
  /** 两人之间的授权全部撤销（取消友好标记时，M4 任务 13） */
  async revokeBetween(a: number, b: number): Promise<number> {
    const hit = this.rows.filter((r) => (r.grantor_id === a && r.grantee_id === b) || (r.grantor_id === b && r.grantee_id === a));
    for (const r of hit) await this.revoke(r.grantor_id, r.id);
    return hit.length;
  }

  async revoke(charId: number, delegationId: number): Promise<Fail | null> {
    if (!isInt(delegationId)) return { code: 'INVALID_INPUT', params: { field: 'delegationId' } };
    const r = await delegationById(this.game.db, delegationId);
    if (!r || (r.grantor_id !== charId && r.grantee_id !== charId)) return { code: 'INVALID_INPUT', params: { field: 'delegationId' } };
    await deleteDelegation(this.game.db, r.id);
    this.rows = this.rows.filter((x) => x.id !== r.id);
    const other = r.grantor_id === charId ? r.grantee_id : r.grantor_id;
    this.game.notify(other, 'normal', r.grantor_id === charId ? '一项舰队托管已被授权人撤销' : '被授权人放弃了一项舰队托管');
    this.game.push(other, ['military']);
    this.game.push(charId, ['military']);
    return null;
  }

  async overview(charId: number): Promise<DelegationOverview> {
    const mine = this.rows.filter((r) => r.grantor_id === charId || r.grantee_id === charId);
    const log = await delegationLogOf(this.game.db, charId);
    const names = await namesOf(this.game.db, [...new Set([...mine.flatMap((r) => [r.grantor_id, r.grantee_id]), ...log.map((l) => Number(l.grantee_id))])]);
    return {
      given: mine.filter((r) => r.grantor_id === charId).map((r) => this.view(r, names)),
      received: mine.filter((r) => r.grantee_id === charId).map((r) => this.view(r, names)),
      log: log.map((l) => ({ at: Number(l.at), granteeName: names.get(Number(l.grantee_id)) ?? '', fleetId: l.fleet_id != null ? Number(l.fleet_id) : null, action: l.action })),
    };
  }

  /** 被授权人用授权做了事：记日志，并给授权人发“重要”通知（11.6）。 */
  async record(by: number, owner: number, fleetId: number | null, action: string, detail?: unknown): Promise<void> {
    if (by === owner) return;
    await insertDelegationLog(this.game.db, { grantorId: owner, granteeId: by, fleetId, action, detail, at: this.game.now() });
    const names = await namesOf(this.game.db, [by]);
    const text = `${names.get(by)} 通过托管：${action}${fleetId != null ? `（舰队 #${fleetId}）` : ''}`;
    this.game.notify(owner, 'important', text);
    // 离线通知（M6 任务 11）
    void this.game.events.emit('notifyEvent', {
      type: 'delegationUsed',
      recipients: [{ kind: 'character', id: owner }],
      title: '托管授权被使用',
      text,
      goto: 'window:military',
      data: fleetId != null ? { fleetId } : {},
      banner: false,
    });
  }

  private view(r: DelegationRow, names: Map<number, string>): Delegation {
    return {
      id: r.id,
      grantorId: r.grantor_id,
      grantorName: names.get(r.grantor_id) ?? '',
      granteeId: r.grantee_id,
      granteeName: names.get(r.grantee_id) ?? '',
      fleetIds: r.fleet_ids,
      preset: r.preset,
      permissions: r.permissions,
      onlyOffline: r.only_offline,
      expiresAt: r.expires_at,
    };
  }
}

const presetName = (p: string) => (p === 'observer' ? '观察员' : p === 'full' ? '全权指挥' : '守备官');
