import {
  DELEGATION_DURATIONS_MS,
  DELEGATION_PRESETS,
  type Delegation,
  type DelegationGrantPayload,
  type DelegationOverview,
  type DelegationPermission,
  type StrategicOrderKind,
  type StrategicOrder,
} from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { memberOf, membersOf } from '../corp/corpRepo';
import type { TurretRules } from '@xj/shared/structure/types';
import type { GameServer } from '../game';
import { nationOf } from '../nation/index';
import { siegeOf } from '../siege/index';
import { structurePermsOf, structuresOf } from '../structure/index';
import { controlOf } from '../territory/control';
import { territoryOf } from '../territory/index';
import { factionRoleOf } from './supplyService';
import { fleetsOfOwner } from './supplyRepo';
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
import { fleetById } from './fleetRepo';
import { coversFleet, coversPlace, organizationAuthority, organizationOwnsPlanet } from './delegationScope';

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
  relationOk: ((a: number, b: number, q?: Queryable) => Promise<boolean>) | null = null;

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
    return this.effective().some((r) => r.org_type == null && r.scope_system_id == null && r.scope_planet_id == null
      && r.grantor_id === owner && r.grantee_id === by && r.permissions.includes(perm)
      && (r.fleet_ids.length === 0 || !!fleet && r.fleet_ids.includes(fleet.id)));
  }

  fleetGrant(by: number, f: FleetRow, perm: DelegationPermission): DelegationRow | undefined {
    if (f.owner_only || f.owner_id === by) return undefined;
    return this.effective().find((r) => r.grantee_id === by && r.permissions.includes(perm) && coversFleet(r, f));
  }

  /** 战略指令的权限：防御类要“防御指令”，进攻要“进攻指令”。 */
  canOrder(by: number, f: FleetRow, kind?: StrategicOrderKind): boolean {
    if (by === f.owner_id) return true;
    return !!this.fleetGrant(by, f, kind && !DEFENSE_KINDS.includes(kind) ? 'attack' : 'defense');
  }

  /** 给 viewer 共享视野的授权人（11.3“共享视野”）。 */
  visionFrom(viewer: number): number[] {
    return [...new Set(this.effective().filter((r) => r.org_type == null && !r.fleet_ids.length && r.scope_system_id == null && r.scope_planet_id == null
      && r.grantee_id === viewer && r.permissions.includes('vision')).map((r) => r.grantor_id))];
  }

  orderGrant(by: number, f: FleetRow, kind: StrategicOrderKind): DelegationRow | undefined {
    return this.fleetGrant(by, f, DEFENSE_KINDS.includes(kind) ? 'defense' : 'attack');
  }

  async checkOrderScope(q: Queryable, grant: DelegationRow, fleet: FleetRow, order: StrategicOrder): Promise<void> {
    if (this.relationOk && !(await this.relationOk(grant.grantor_id, grant.grantee_id, q))) bail('NO_PERMISSION');
    if (grant.org_type) {
      const authority = await organizationAuthority(this.game, q, grant.grantor_id, grant.org_type);
      const perm = DEFENSE_KINDS.includes(order.kind) ? 'defense' : 'attack';
      if (!authority || authority.id !== grant.org_id || !authority.permissions.has(perm)) bail('NO_PERMISSION');
    }
    const target = order.targetFleetId != null ? await fleetById(q, order.targetFleetId) : null;
    const planet = order.planetId != null ? this.game.map.planets[order.planetId] : undefined;
    const systemId = planet?.systemId ?? order.systemId ?? target?.system_id ?? fleet.system_id;
    if (grant.scope_system_id != null && grant.scope_system_id !== systemId) bail('NO_PERMISSION', { reason: 'delegationScope' });
    if (grant.scope_planet_id != null && grant.scope_planet_id !== order.planetId) bail('NO_PERMISSION', { reason: 'delegationScope' });
    if (DEFENSE_KINDS.includes(order.kind) && grant.org_type && grant.org_id != null && systemId !== fleet.system_id) {
      const capital = this.game.map.systems[systemId]?.capitalPlanetId;
      if (capital == null || !(await organizationOwnsPlanet(this.game, q, grant.org_type, grant.org_id, capital))) bail('NO_PERMISSION', { reason: 'delegationScope' });
    }
  }

  async recruitmentGrant(q: Queryable, charId: number, id: number, fleet: FleetRow): Promise<DelegationRow | null> {
    const row = await delegationById(q, id, true);
    if (!row?.org_type || row.grantee_id !== charId || !row.permissions.includes('recruit') || fleet.owner_only || !coversFleet(row, fleet)) return null;
    if ((row.expires_at != null && row.expires_at <= this.game.now()) || (row.only_offline && this.online(row.grantor_id))) return null;
    if (this.relationOk && !(await this.relationOk(row.grantor_id, charId, q))) return null;
    const authority = await organizationAuthority(this.game, q, row.grantor_id, row.org_type);
    return authority && authority.id === row.org_id && authority.permissions.has('recruit') ? row : null;
  }

  activeRecruitment(charId: number, id: number): DelegationRow | undefined {
    return this.effective().find((r) => r.id === id && r.grantee_id === charId && r.org_type && r.permissions.includes('recruit'));
  }

  refreshBudget(id: number, spent: number): void {
    const row = this.rows.find((item) => item.id === id);
    if (row) row.recruit_spent = spent;
  }

  async placeGrant(q: Queryable, by: number, perm: DelegationPermission, systemId: number, planetId?: number, owner?: number): Promise<DelegationRow | undefined> {
    for (const grant of this.effective()) {
      if (grant.grantee_id !== by || !grant.permissions.includes(perm) || !coversPlace(grant, systemId, planetId)) continue;
      if (!grant.org_type) {
        if (grant.grantor_id === owner) return grant;
      } else if (grant.org_id != null && await organizationOwnsPlanet(this.game, q, grant.org_type, grant.org_id, planetId ?? this.game.map.systems[systemId]?.capitalPlanetId)) {
        if (owner != null && grant.org_type === 'playerFaction' && owner !== -grant.org_id) continue;
        if (owner != null && grant.org_type === 'corp' && (await memberOf(q, owner))?.corp_id !== grant.org_id) continue;
        const authority = await organizationAuthority(this.game, q, grant.grantor_id, grant.org_type);
        if (authority?.id === grant.org_id && authority.permissions.has(perm)) return grant;
      }
    }
    return undefined;
  }

  async planOwners(by: number): Promise<number[]> {
    const owners = new Set<number>();
    for (const grant of this.effective()) {
      if (grant.grantee_id !== by || !grant.permissions.includes('viewPlans') || grant.fleet_ids.length) continue;
      if (!grant.org_type) owners.add(grant.grantor_id);
      else if (grant.org_id != null && grant.org_type === 'playerFaction') owners.add(-grant.org_id);
      else if (grant.org_id != null) for (const member of await membersOf(this.game.db, grant.org_id)) owners.add(member.character_id);
    }
    return [...owners];
  }

  async grant(charId: number, p: DelegationGrantPayload): Promise<Fail | Delegation> {
    if (typeof p?.granteeName !== 'string' || !p.granteeName) return { code: 'INVALID_INPUT', params: { field: 'granteeName' } };
    if (!(p.preset in DELEGATION_PRESETS)) return { code: 'INVALID_INPUT', params: { field: 'preset' } };
    if (p.durationMs != null && !(DELEGATION_DURATIONS_MS as readonly number[]).includes(p.durationMs)) return { code: 'INVALID_INPUT', params: { field: 'durationMs' } };
    const fleetIds = p.fleetIds ?? [];
    if (!Array.isArray(fleetIds) || !fleetIds.every(isInt)) return { code: 'INVALID_INPUT', params: { field: 'fleetIds' } };
    const q = this.game.db;
    if (p.organization != null && p.organization !== 'corp' && p.organization !== 'playerFaction') return { code: 'INVALID_INPUT', params: { field: 'organization' } };
    if (p.planetId != null && (!isInt(p.planetId) || !this.game.map.planets[p.planetId])) return { code: 'INVALID_INPUT', params: { field: 'planetId' } };
    if (p.systemId != null && (!isInt(p.systemId) || !this.game.map.systems[p.systemId])) return { code: 'INVALID_INPUT', params: { field: 'systemId' } };
    if (p.recruitBudget != null && (!isInt(p.recruitBudget) || p.recruitBudget < 0)) return { code: 'INVALID_INPUT', params: { field: 'recruitBudget' } };
    const organization = p.organization ? await organizationAuthority(this.game, q, charId, p.organization) : null;
    if (p.organization && !organization) return { code: 'NO_PERMISSION' };
    const planetSystem = p.planetId != null ? this.game.map.planets[p.planetId].systemId : undefined;
    if (p.systemId != null && planetSystem != null && p.systemId !== planetSystem) return { code: 'INVALID_INPUT', params: { field: 'systemId' } };
    if (p.planetId != null && p.organization && organization && !(await organizationOwnsPlanet(this.game, q, p.organization, organization.id, p.planetId))) return { code: 'NO_PERMISSION' };
    const scope = { org_type: p.organization ?? null, org_id: organization?.id ?? null, grantor_id: charId,
      fleet_ids: fleetIds, scope_system_id: p.systemId ?? planetSystem ?? null, scope_planet_id: p.planetId ?? null };
    const permissions = DELEGATION_PRESETS[p.preset].filter((perm) => organization ? organization.permissions.has(perm) : perm !== 'recruit');
    const granteeId = await characterIdByName(q, p.granteeName);
    if (granteeId == null || granteeId === charId) return { code: 'INVALID_INPUT', params: { field: 'granteeName' } };
    if (this.relationOk && !(await this.relationOk(charId, granteeId))) return { code: 'NO_PERMISSION', params: { reason: 'notFriendly' } };
    for (const id of new Set(fleetIds)) {
      const f = await fleetById(q, id);
      if (!f || !coversFleet(scope, f)) return { code: 'INVALID_INPUT', params: { field: 'fleetIds' } };
    }
    const now = this.game.now();
    const row = await insertDelegation(q, {
      grantorId: charId,
      granteeId,
      fleetIds,
      permissions,
      preset: p.preset,
      onlyOffline: !!p.onlyOffline,
      expiresAt: p.durationMs != null ? now + p.durationMs : null,
      at: now,
      organization: p.organization,
      orgId: organization?.id,
      systemId: p.systemId ?? planetSystem,
      planetId: p.planetId,
      recruitBudget: permissions.includes('recruit') ? p.recruitBudget : undefined,
    });
    this.rows.push(row);
    const names = await namesOf(q, [charId, granteeId]);
    this.game.notify(granteeId, 'important', `${names.get(charId)} 把舰队托管给了你（${presetName(p.preset)}）`);
    this.game.push(granteeId, ['military']);
    this.game.push(charId, ['military']);
    return this.view(row, names);
  }

  async structureGrant(by: number, location: { owner_corp_id: number; system_id: number; planet_id: number }, issuer?: number): Promise<DelegationRow | undefined> {
    const q = this.game.db;
    for (const grant of this.effective()) {
      if (grant.grantee_id !== by || (issuer != null && issuer !== grant.grantor_id) || !grant.permissions.includes('structure')
        || !coversPlace(grant, location.system_id, location.planet_id)) continue;
      if (!grant.org_type) {
        const p = await structurePermsOf(q, grant.grantor_id);
        if (p?.manage && p.corpId === location.owner_corp_id) return grant;
        continue;
      }
      const authority = await organizationAuthority(this.game, q, grant.grantor_id, grant.org_type);
      if (!authority || authority.id !== grant.org_id || !authority.permissions.has('structure')) continue;
      if (grant.org_type === 'corp' && location.owner_corp_id === authority.id) return grant;
      if (grant.org_type === 'playerFaction' && nationOf(this.game).service.byId(authority.id)?.main_corp_id === location.owner_corp_id
        && await organizationOwnsPlanet(this.game, q, grant.org_type, authority.id, location.planet_id)) return grant;
    }
    return undefined;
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
    const owner = await canManage(by) ? by : (await this.structureGrant(by, row))?.grantor_id ?? null;
    if (owner == null) return { code: 'NO_PERMISSION', params: { reason: 'structure' } };
    const r = await svc.setTurretRules(structureId, rules);
    if (r) return r;
    await this.record(by, owner, null, `修改了建筑「${row.settings.name || row.type_key}」的炮台交战规则`);
    return null;
  }

  /** 能替 by 做“建筑操作”的人：本人能做就是本人，否则是给了 by“建筑操作”授权、且自己能做的授权人 */
  private async structureOwner(by: number, planetId: number, can: (charId: number) => Promise<boolean>): Promise<number | null> {
    if (await can(by)) return by;
    const systemId = this.game.map.planets[planetId].systemId;
    const organization = await this.placeGrant(this.game.db, by, 'structure', systemId, planetId);
    if (organization) return organization.grantor_id;
    for (const grant of this.effective()) {
      if (grant.org_type == null && grant.grantee_id === by && grant.permissions.includes('structure') && coversPlace(grant, systemId, planetId)
        && await can(grant.grantor_id)) return grant.grantor_id;
    }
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
    const owner = await this.structureOwner(by, planetId, can);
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

  /** 组织或战争关系变化使授权失效，也撤掉尚未进入离线生效期的授权。 */
  async revalidateRelations(): Promise<void> {
    if (!this.relationOk) return;
    const now = this.game.now();
    const checked = new Set<string>();
    for (const row of this.rows) {
      if (row.expires_at != null && row.expires_at <= now) continue;
      const a = row.grantor_id;
      const b = row.grantee_id;
      if (row.org_type) {
        const organization = await organizationAuthority(this.game, this.game.db, a, row.org_type);
        if (!organization || organization.id !== row.org_id || row.permissions.some((perm) => !organization.permissions.has(perm))) {
          await this.revoke(a, row.id);
          continue;
        }
      }
      const key = `${Math.min(a, b)}:${Math.max(a, b)}`;
      if (checked.has(key)) continue;
      checked.add(key);
      if (!(await this.relationOk(a, b))) await this.revokeBetween(a, b);
    }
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
    const q = this.game.db;
    const role = await factionRoleOf(this.game, q, charId);
    const fleetChoices = role ? await fleetsOfOwner(q, 'playerFaction', -role.factionId) : [];
    const organizationChoices: NonNullable<DelegationOverview['organizationChoices']> = [];
    for (const type of ['corp', 'playerFaction'] as const) {
      const authority = await organizationAuthority(this.game, q, charId, type);
      if (!authority) continue;
      const fleets = fleetChoices.filter((f) => type === 'corp' ? f.quota_corp_id === authority.id : f.quota_corp_id == null);
      organizationChoices.push({ type, id: authority.id, fleets: fleets.map((f) => ({ id: f.id, name: f.name })) });
    }
    return {
      given: mine.filter((r) => r.grantor_id === charId).map((r) => this.view(r, names)),
      received: mine.filter((r) => r.grantee_id === charId).map((r) => this.view(r, names)),
      organizationChoices,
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
      ...(r.org_type && r.org_id != null ? { organization: { type: r.org_type, id: r.org_id } } : {}),
      systemId: r.scope_system_id,
      planetId: r.scope_planet_id,
      recruitBudget: r.recruit_budget,
      recruitSpent: r.recruit_spent,
    };
  }
}

const presetName = (p: string) => (p === 'observer' ? '观察员' : p === 'full' ? '全权指挥' : '守备官');
