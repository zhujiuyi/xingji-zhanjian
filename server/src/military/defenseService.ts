import { combatPower } from '@xj/shared/formulas/battle';
import { hullCombatOf } from '@xj/shared/formulas/military';
import { wanxiangSystems } from '@xj/shared/formulas/strategic';
import type { DefensePlan, DefensePlanSavePayload } from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { Queryable } from '../db/db';
import { memberOf } from '../corp/corpRepo';
import type { GameServer } from '../game';
import type { StrategicService } from '../strategic/strategicService';
import { structuresOf } from '../structure/index';
import { mainCorpOfNation } from '../structure/repo';
import { controlOf } from '../territory/control';
import { territoryOf } from '../territory/index';
import type { DelegationService } from './delegationService';
import { fleetsByIds, squadronsOf, type FleetRow } from './fleetRepo';
import { factionRoleOf } from './supplyService';
import { coversFleet } from './delegationScope';

interface PlanRow {
  id: number;
  owner_id: number;
  system_id: number;
  station_id: number | null;
  garrison_fleet_ids: number[];
  reinforce_fleet_ids: number[];
  retreat: 'holdOut' | 'preserve';
  protect_fleet_ids: number[];
  planet_id: number | null;
}

const json = <T>(v: unknown): T => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T));
const norm = (r: PlanRow): PlanRow => ({
  ...r,
  garrison_fleet_ids: json<number[]>(r.garrison_fleet_ids),
  reinforce_fleet_ids: json<number[]>(r.reinforce_fleet_ids),
  protect_fleet_ids: json<number[]>(r.protect_fleet_ids),
  planet_id: r.planet_id == null ? null : Number(r.planet_id),
});
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const intList = (v: unknown): v is number[] => Array.isArray(v) && v.length <= 50 && v.every(isInt);

async function plansOf(q: Queryable, ownerIds: number[]): Promise<PlanRow[]> {
  if (!ownerIds.length) return [];
  return (await q.query<PlanRow>(`select * from defense_plan where owner_id = any($1) order by id`, [ownerIds])).map(norm);
}
async function plansIn(q: Queryable, systemId: number): Promise<PlanRow[]> {
  return (await q.query<PlanRow>(`select * from defense_plan where system_id = $1 order by id`, [systemId])).map(norm);
}
async function planById(q: Queryable, id: number): Promise<PlanRow | null> {
  const [r] = await q.query<PlanRow>(`select * from defense_plan where id = $1`, [id]);
  return r ? norm(r) : null;
}

/**
 * 防御预案（M3 任务 8，《舰队指挥与战略层设计》7.1；M3 拍板 4：挂在驻守点）：
 * 每个角色每个星系一份——驻军（保存时让这些舰队去驻守）、增援规则（这里一开战就调这些舰队过来）、
 * 撤退条件（死守 = 驻军在本星系交战时不撤退；保存兵力 = 按各舰队自己的撤退条件）、优先保护目标（这些舰队在本星系交战也触发增援）。
 * 被授权人有“查看预案”能看、有“编辑预案”能改（替授权人保存）。
 * M5（任务 13）：预案可挂在本军团的封地星球上（planetId），要该星球直接持有军团的 fief.defense 权限，驻军总战力不超过驻守上限。
 */
export class DefenseService {
  private readonly approachInFlight = new Set<number>();
  /** 已经为某场战斗触发过的预案（战斗编号:预案编号） */
  private readonly triggered = new Set<string>();
  /**
   * 星球的驻守上限（战力值，M5 工程决定 9、14）：防御开发等级对应的 garrisonCap × 星球系数。
   * 默认直接读 planet_state.dev_def 和 pack.defenseDev；任务 10 的防御数值查询就绪后可整体替换成它。
   */
  garrisonCapOf: (planetId: number) => Promise<number> = (planetId) => this.defaultGarrisonCap(planetId);

  constructor(
    private readonly game: GameServer,
    private readonly delegation: DelegationService,
    private readonly strategic: () => StrategicService,
  ) {}

  private view(r: PlanRow): DefensePlan {
    return {
      id: r.id,
      ownerId: r.owner_id,
      systemId: r.system_id,
      stationId: r.station_id,
      garrisonFleetIds: r.garrison_fleet_ids,
      reinforceFleetIds: r.reinforce_fleet_ids,
      retreat: r.retreat,
      protectFleetIds: r.protect_fleet_ids,
      planetId: r.planet_id,
    };
  }

  /** 星球系数 = 防御基础值 ÷ 100 × 区域系数（首都星系、核心星系、封地区、无主区；《宇宙结构与社交设计》3.2） */
  private planetCoef(planetId: number): number {
    const map = this.game.map;
    const planet = map.planets[planetId];
    const sys = map.systems[planet.systemId];
    const z = this.game.pack.defenseDev.zoneCoef;
    const zone = map.regions[sys.regionId]?.zone;
    const coef = sys.isCapital ? z.capital : zone === 'core' ? z.core : zone === 'fief' ? z.fief : z.wild;
    return (planet.defenseBase / 100) * coef;
  }

  private async defaultGarrisonCap(planetId: number): Promise<number> {
    const [st] = await this.game.db.query<{ dev_def: number }>(`select dev_def from planet_state where planet_id = $1`, [planetId]);
    const rows = this.game.pack.defenseDev.rows;
    const row = rows[Math.max(0, Math.min(Number(st?.dev_def ?? 0), rows.length - 1))];
    return Math.floor(row.garrisonCap * this.planetCoef(planetId));
  }

  /**
   * 挂到封地星球的校验（M5 工程决定 14）：所有者所在军团是这颗星球的直接持有者、所有者有 fief.defense，
   * 驻军总战力不超过驻守上限。
   */
  private async checkFiefPlanet(owner: number, planetId: number, garrison: number[]): Promise<Fail | null> {
    const fiefs = territoryOf(this.game).fiefs;
    // M6 任务 11：玩家势力的预案挂到本势力控制的星球
    if (owner < 0) {
      if (controlOf(this.game).planetController(planetId) !== `pf:${-owner}`) return { code: 'NO_PERMISSION', params: { reason: 'notFiefHolder' } };
      return this.checkGarrisonCap(planetId, garrison);
    }
    const ctx = await fiefs.corpCtx(this.game.db, owner);
    if (!ctx) return { code: 'NO_PERMISSION', params: { reason: 'noCorp' } };
    if (!ctx.perms.has('fief.defense')) return { code: 'NO_PERMISSION', params: { permission: 'fief.defense' } };
    const holder = await fiefs.directHolderOfPlanet(this.game.db, planetId);
    if (holder?.holder.type !== 'corp' || holder.holder.id !== ctx.corp.id) return { code: 'NO_PERMISSION', params: { reason: 'notFiefHolder' } };
    return this.checkGarrisonCap(planetId, garrison);
  }

  /** 用标准装配的驻军总战力核对星球的驻守上限。 */
  private async checkGarrisonCap(planetId: number, garrison: number[]): Promise<Fail | null> {
    const squads = await squadronsOf(this.game.db, garrison);
    const power = squads.reduce((n, sq) => {
      const hull = hullCombatOf(this.game.pack, sq.type_key);
      return n + (hull ? combatPower(hull.ehp, hull.dps) * sq.count : 0);
    }, 0);
    const cap = await this.garrisonCapOf(planetId);
    if (power > cap) return { code: 'INVALID_INPUT', params: { reason: 'garrisonCap', power, cap } };
    return null;
  }

  /**
   * 能不能看 / 改某所有者的预案：角色本人，或有“查看 / 编辑预案”授权；玩家势力的预案（所有者编号为负，M6 任务 11）
   * 由领袖和“军务”编辑，领袖、军务、军需可以查看。
   */
  private async directPlanAccess(charId: number, owner: number, perm: 'viewPlans' | 'editPlans'): Promise<boolean> {
    if (owner > 0) return charId === owner;
    const role = await factionRoleOf(this.game, this.game.db, charId);
    if (!role || role.factionId !== -owner) return false;
    return role.leader || role.posts.includes('military') || (perm === 'viewPlans' && role.posts.includes('quartermaster'));
  }

  async save(charId: number, p: DefensePlanSavePayload): Promise<Fail | DefensePlan> {
    const owner = p?.ownerId ?? charId;
    if (!isInt(owner)) return { code: 'INVALID_INPUT', params: { field: 'ownerId' } };
    const map = this.game.map;
    if (!isInt(p.systemId) || !map.systems[p.systemId] || wanxiangSystems(map).has(p.systemId)) return { code: 'INVALID_INPUT', params: { field: 'systemId' } };
    const delegated = await this.directPlanAccess(charId, owner, 'editPlans') ? null
      : await this.delegation.placeGrant(this.game.db, charId, 'editPlans', p.systemId, p.planetId ?? undefined, owner);
    if (delegated === undefined) return { code: 'NO_PERMISSION', params: { reason: 'editPlans' } };
    if (p.stationId != null && (!isInt(p.stationId) || map.stations[p.stationId]?.systemId !== p.systemId)) return { code: 'INVALID_INPUT', params: { field: 'stationId' } };
    if (!intList(p.garrisonFleetIds) || !intList(p.reinforceFleetIds) || !intList(p.protectFleetIds)) return { code: 'INVALID_INPUT', params: { field: 'fleetIds' } };
    if (p.retreat !== 'holdOut' && p.retreat !== 'preserve') return { code: 'INVALID_INPUT', params: { field: 'retreat' } };
    const all = [...new Set([...p.garrisonFleetIds, ...p.reinforceFleetIds, ...p.protectFleetIds])];
    const fleets = await fleetsByIds(this.game.db, all);
    if (fleets.length !== all.length || fleets.some((f) => delegated ? !coversFleet(delegated, f) : f.owner_id !== owner)) return { code: 'INVALID_INPUT', params: { field: 'fleetIds' } };
    // M5：挂到本军团封地星球（星球须在本星系；直接持有、fief.defense、驻守上限）
    const planetId = p.planetId ?? null;
    if (planetId != null) {
      if (!isInt(planetId) || map.planets[planetId]?.systemId !== p.systemId) return { code: 'INVALID_INPUT', params: { field: 'planetId' } };
      const bad = await this.checkFiefPlanet(owner, planetId, [...new Set(p.garrisonFleetIds)]);
      if (bad) return bad;
    }
    const [row] = await this.game.db.query<PlanRow>(
      `insert into defense_plan (owner_id, system_id, station_id, garrison_fleet_ids, reinforce_fleet_ids, retreat, protect_fleet_ids, planet_id, created_at, updated_at)
       values ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7::jsonb, $8, $9, $9)
       on conflict (owner_id, system_id) do update set station_id = excluded.station_id, garrison_fleet_ids = excluded.garrison_fleet_ids,
         reinforce_fleet_ids = excluded.reinforce_fleet_ids, retreat = excluded.retreat, protect_fleet_ids = excluded.protect_fleet_ids,
         planet_id = excluded.planet_id, updated_at = excluded.updated_at
       returning *`,
      [owner, p.systemId, p.stationId ?? null, JSON.stringify(p.garrisonFleetIds), JSON.stringify(p.reinforceFleetIds), p.retreat, JSON.stringify(p.protectFleetIds), planetId, this.game.now()],
    );
    // 驻军去驻守（以所有者身份下令：编辑预案的权限已经包含调动驻军）
    const toMove = fleets.filter((f) => p.garrisonFleetIds.includes(f.id) && f.status !== 'combat' && !(f.system_id === p.systemId && f.orders[0]?.kind === 'garrison'));
    if (toMove.length) {
      await this.strategic().setOrders(owner, { fleetIds: toMove.map((f) => f.id), order: { kind: 'garrison', systemId: p.systemId, stationId: p.stationId ?? undefined } });
    }
    if (delegated) await this.delegation.record(charId, delegated.grantor_id, null, `修改了 ${map.systems[p.systemId].name} 的防御预案`);
    this.game.push(owner > 0 ? owner : charId, ['military']);
    return this.view(norm(row));
  }

  async remove(charId: number, planId: number): Promise<Fail | null> {
    const r = isInt(planId) ? await planById(this.game.db, planId) : null;
    if (!r) return { code: 'INVALID_INPUT', params: { field: 'planId' } };
    const delegated = await this.directPlanAccess(charId, r.owner_id, 'editPlans') ? null
      : await this.delegation.placeGrant(this.game.db, charId, 'editPlans', r.system_id, r.planet_id ?? undefined, r.owner_id);
    if (delegated === undefined) return { code: 'NO_PERMISSION', params: { reason: 'editPlans' } };
    await this.game.db.query(`delete from defense_plan where id = $1`, [r.id]);
    if (delegated) await this.delegation.record(charId, delegated.grantor_id, null, `删除了 ${this.game.map.systems[r.system_id]?.name ?? ''} 的防御预案`);
    this.game.push(r.owner_id > 0 ? r.owner_id : charId, ['military']);
    return null;
  }

  /** 自己的预案，加上授权给自己“查看预案”的授权人的预案，以及（领袖、军务、军需）本玩家势力的预案。 */
  async query(charId: number): Promise<DefensePlan[]> {
    const grantors = await this.delegation.planOwners(charId);
    const role = await factionRoleOf(this.game, this.game.db, charId);
    const owners = [charId, ...grantors, ...(role ? [-role.factionId] : [])];
    const out: DefensePlan[] = [];
    for (const r of await plansOf(this.game.db, owners)) {
      if (await this.directPlanAccess(charId, r.owner_id, 'viewPlans')
        || await this.delegation.placeGrant(this.game.db, charId, 'viewPlans', r.system_id, r.planet_id ?? undefined, r.owner_id)) out.push(this.view(r));
    }
    return out;
  }

  /** 撤退条件覆盖：驻军在预案星系交战、预案为死守时，不撤退（返回 1）；否则 null。 */
  async retreatOverride(q: Queryable, f: FleetRow): Promise<number | null> {
    const [r] = await q.query<PlanRow>(`select * from defense_plan where owner_id = $1 and system_id = $2`, [f.owner_id, f.system_id]);
    if (!r) return null;
    const p = norm(r);
    return p.retreat === 'holdOut' && p.garrison_fleet_ids.includes(f.id) ? 1 : null;
  }

  /**
   * 开战：本星系有谁的预案、且他的驻军或优先保护目标在这场战斗里，就按增援规则调兵（7.2 自动应急），每场战斗每份预案只触发一次。
   * 返回调动的舰队数。
   */
  async onBattle(battleId: number, systemId: number, fleetIds: number[]): Promise<number> {
    let moved = 0;
    for (const plan of await plansIn(this.game.db, systemId)) {
      const key = `${battleId}:${plan.id}`;
      if (this.triggered.has(key)) continue;
      const involved = fleetIds.some((id) => plan.garrison_fleet_ids.includes(id) || plan.protect_fleet_ids.includes(id));
      if (!involved) continue;
      this.triggered.add(key);
      moved += await this.reinforce(plan);
    }
    return moved;
  }

  /** 行星围困直接触发仍归当前持有者的预案；已经出发的增援继续按原航路前进。 */
  async onPlanetSiege(planetId: number): Promise<number> {
    const systemId = this.game.map.planets[planetId]?.systemId;
    const controller = controlOf(this.game).planetController(planetId);
    if (systemId == null || controller == null) return 0;
    const plans = (await plansIn(this.game.db, systemId)).filter((plan) => plan.planet_id === planetId);
    if (!plans.length) return 0;
    const fiefs = territoryOf(this.game).fiefs;
    const holder = await fiefs.directHolderOfPlanet(this.game.db, planetId);
    let moved = 0;
    for (const plan of plans) {
      if (plan.owner_id < 0) {
        if (controller !== `pf:${-plan.owner_id}`) continue;
      } else {
        const context = await fiefs.corpCtx(this.game.db, plan.owner_id);
        if (holder?.holder.type !== 'corp' || context?.corp.id !== holder.holder.id || !context.perms.has('fief.defense')) continue;
      }
      moved += await this.reinforce(plan);
    }
    return moved;
  }

  private async reinforce(plan: PlanRow, early = false): Promise<number> {
    const systemId = plan.system_id;
    const reinforce = (await fleetsByIds(this.game.db, plan.reinforce_fleet_ids)).filter((f) => {
      const order = f.orders[0];
      return f.owner_id === plan.owner_id && f.status !== 'combat' && f.system_id !== systemId
        && !(order?.kind === 'garrison' && order.systemId === systemId);
    });
    if (!reinforce.length) return 0;
    const result = await this.strategic().setOrders(plan.owner_id, { fleetIds: reinforce.map((f) => f.id), order: { kind: 'garrison', systemId, stationId: plan.station_id ?? undefined } });
    if (result != null) return 0;
    const system = this.game.map.systems[systemId]?.name ?? '';
    const reason = early ? `监听站发现舰队正在接近 ${system}` : `${system} 遭到攻击`;
    const text = `${reason}，防御预案已调动 ${reinforce.length} 支舰队增援`;
    if (plan.owner_id > 0) this.game.notify(plan.owner_id, 'urgent', text);
    void this.game.events.emit('notifyEvent', {
      type: 'defensePlanTriggered',
      recipients: [plan.owner_id > 0 ? { kind: 'character', id: plan.owner_id } : { kind: 'polity', key: `pf:${-plan.owner_id}` }],
      title: '防御预案触发',
      text,
      goto: `system:${systemId}`,
      mergeKey: `defensePlan:${plan.id}`,
      data: { systemId, planId: plan.id },
    });
    return reinforce.length;
  }

  /** 敌方明确向预案保护目标进攻，且行军位置已进入守方监听范围。 */
  async onFleetApproach(fleetId: number): Promise<number> {
    const structures = structuresOf(this.game);
    if (!structures.hasActiveListeningPosts()) return 0;
    const [fleet] = await fleetsByIds(this.game.db, [fleetId]);
    const order = fleet?.orders[0];
    if (!fleet || fleet.status !== 'marching' || (order?.kind !== 'attack' && order?.kind !== 'siege')) return 0;
    const targetFleet = order.targetFleetId == null ? undefined : (await fleetsByIds(this.game.db, [order.targetFleetId]))[0];
    const targetSystem = targetFleet?.system_id ?? order.systemId;
    if (targetSystem == null || fleet.system_id === targetSystem) return 0;
    let moved = 0;
    for (const plan of await plansIn(this.game.db, targetSystem)) {
      if (plan.owner_id === fleet.owner_id) continue;
      const directed = targetFleet && [...plan.garrison_fleet_ids, ...plan.protect_fleet_ids].includes(targetFleet.id)
        || order.kind === 'siege' && order.planetId != null && order.planetId === plan.planet_id;
      if (!directed && !this.strategic().polity.atWar(fleet.owner_id, plan.owner_id, targetSystem)) continue;
      const corpId = plan.owner_id > 0 ? (await memberOf(this.game.db, plan.owner_id))?.corp_id
        : await mainCorpOfNation(this.game.db, -plan.owner_id);
      if (corpId == null || !structures.listeningCoverage(Number(corpId)).systemIds.includes(fleet.system_id)) continue;
      if (this.approachInFlight.has(plan.id)) continue;
      this.approachInFlight.add(plan.id);
      try {
        moved += await this.reinforce(plan, true);
      } finally {
        this.approachInFlight.delete(plan.id);
      }
    }
    return moved;
  }

  forgetBattle(battleId: number): void {
    for (const k of [...this.triggered]) if (k.startsWith(`${battleId}:`)) this.triggered.delete(k);
  }
}
