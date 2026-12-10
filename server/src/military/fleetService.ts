import { commanderWageOf, dailyRentOf, hullCombatOf, strengthOf } from '@xj/shared/formulas/military';
import { crewGradeCounts, crewRoster } from '@xj/shared/formulas/crew';
import { contributionHirePerDay } from '@xj/shared/formulas/nation';
import { isNpcFactionKey } from '@xj/shared/nation/types';
import { wanxiangSystems } from '@xj/shared/formulas/strategic';
import {
  DEFAULT_TACTICS,
  type CommanderInfo,
  type FleetDismissPayload,
  type FleetInfo,
  type FleetOrganizePayload,
  type FleetRecruitPayload,
  type FleetTacticsPayload,
  type FleetTemplateApplyPayload,
  type FleetTemplateSavePayload,
  type HireOffer,
  type MilitaryOverview,
  type SquadronInfo,
} from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { anomalyFleetDeployment } from '../anomaly/repo';
import { AssetError, bail, whereIs } from '../asset/assetService';
import { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import { addBalance } from '../db/repos/walletRepo';
import type { ItemRow } from '../db/rows';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { recordRookieActivity } from '../missions/rookieRoutes';
import { namesOf } from './delegationRepo';
import {
  deleteFleet,
  deleteSquadron,
  fleetById,
  fleetsOf,
  fleetsRentDue,
  fleetsToReplenish,
  insertFleet,
  insertSquadron,
  saveTemplate,
  squadronById,
  squadronDroneRoster,
  squadronsOf,
  templatesOf,
  updateFleet,
  updateSquadron,
  type FleetRow,
  type SquadronRow,
} from './fleetRepo';

export const DAY_MS = 86_400_000;
/** 雇佣、补员、日租的流水代码（《经济与产业设计》9.2：S10 雇佣 NPC）。 */
export const RENT_CODE = 'S10';
const NAME_MAX = 24;

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const validName = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.trim().length <= NAME_MAX;

/** 一份编制里每艘船的租金和兵力点合计。 */
export interface Totals {
  ships: number;
  strength: number;
  rent: number;
}

/**
 * 编制与招募（M3 任务 3）：船坞雇佣（扣首日租金，S10）、解雇、编制调整、模板与自动补员、规模上限、按天收租。
 * 舰队以数据库为准；角色的资产和钱包操作沿用 AssetService 的按角色串行队列。
 */
export class FleetService {
  constructor(private readonly game: GameServer) {}

  private get cfg() {
    return this.game.pack.military;
  }

  /** 舰型的日租和兵力点（不可雇佣的舰型返回 null）。 */
  offerOf(typeKey: string): HireOffer | null {
    const t = this.game.pack.ships[typeKey];
    if (!t || !this.cfg.hireable.includes(typeKey)) return null;
    const strength = strengthOf(t.class);
    return { typeKey, dailyRent: dailyRentOf(strength, this.cfg.rentPerStrength), strength };
  }

  hireOffers(): HireOffer[] {
    return this.cfg.hireable.map((k) => this.offerOf(k)).filter((o): o is HireOffer => !!o);
  }

  totals(list: { typeKey: string; count: number }[]): Totals {
    const r: Totals = { ships: 0, strength: 0, rent: 0 };
    for (const s of list) {
      const t = this.game.pack.ships[s.typeKey];
      if (!t) continue;
      r.ships += s.count;
      const k = strengthOf(t.class);
      r.strength += k * s.count;
      r.rent += dailyRentOf(k, this.cfg.rentPerStrength) * s.count;
    }
    return r;
  }

  /** 船坞：NPC 空间站有“工业”服务即可雇佣（M3 工程决定 7）；万象星域禁止军队，不能雇佣（工程决定 13）。 */
  hasShipyard(stationId: number): boolean {
    const st = this.game.map.stations[stationId];
    const type = st ? this.game.pack.stations[st.stationType] : undefined;
    return !!type?.services.includes('industry') && !wanxiangSystems(this.game.map).has(st!.systemId);
  }

  private squadInfo(s: SquadronRow): SquadronInfo {
    const t = hullCombatOf(this.game.pack, s.type_key);
    let hp = 1;
    const pool = s.hp_pool;
    if (t && s.count > 0 && (pool.shield != null || pool.armor != null || pool.hull != null)) {
      const full = (t.shield + t.armor + t.hull) * s.count;
      const p = poolOf(this.game, s);
      hp = full > 0 ? Math.max(0, Math.min(1, (p.shield + p.armor + p.hull) / full)) : 1;
    }
    const roster = crewRoster(s.crew_service, s.count, s.crew_grade);
    const crewMix = crewGradeCounts(roster);
    const crewGrade = (['recruit', 'regular', 'veteran', 'elite'] as const).find(grade => crewMix[grade]) ?? s.crew_grade;
    return { id: s.id, typeKey: s.type_key, count: s.count, crewGrade, crewMix, hp };
  }

  private commanderOnDuty(f: FleetRow): number | undefined {
    const local = this.game.universe.systems.get(f.system_id);
    const controller = local && [...local.ai.squadrons.values()].find((s) => s.fleet?.id === f.id && s.controllerId != null)?.controllerId;
    return controller ?? f.orders[0]?.issuedBy;
  }

  fleetInfo(f: FleetRow, squads: SquadronRow[], currentCommander?: string): FleetInfo {
    const mine = squads.filter((s) => s.fleet_id === f.id);
    const totals = this.totals(mine.map((s) => ({ typeKey: s.type_key, count: s.count })));
    return {
      id: f.id,
      ownerId: f.owner_id,
      name: f.name,
      systemId: f.system_id,
      stationId: f.station_id,
      status: f.status,
      commanderId: f.commander_id,
      ...(currentCommander ? { currentCommander } : {}),
      squadrons: mine.map((s) => this.squadInfo(s)),
      orders: f.orders,
      tactics: { ...DEFAULT_TACTICS, ...f.tactics },
      nextSystemId: f.next_system_id,
      nextArriveAt: f.next_arrive_at,
      supply: f.supply,
      morale: f.morale,
      autoReplenish: f.auto_replenish,
      ownerOnly: f.owner_only,
      rentCurrency: f.rent_currency,
      dailyRent: f.rent_currency === 'contribution' ? contributionHirePerDay(this.game.pack.nation, totals.strength) : totals.rent,
    };
  }

  async fleetInfoById(q: Queryable, id: number): Promise<FleetInfo | null> {
    const f = await fleetById(q, id);
    if (!f) return null;
    const actor = this.commanderOnDuty(f);
    const names = actor != null ? await namesOf(q, [actor]) : null;
    return this.fleetInfo(f, await squadronsOf(q, [id]), actor != null ? names?.get(actor) : undefined);
  }

  /** 角色全部舰队的规模合计。 */
  async usedBy(q: Queryable, charId: number): Promise<Totals> {
    const fleets = await fleetsOf(q, charId);
    const squads = await squadronsOf(
      q,
      fleets.map((f) => f.id),
    );
    return this.totals(squads.map((s) => ({ typeKey: s.type_key, count: s.count })));
  }

  async overview(charId: number): Promise<MilitaryOverview> {
    const q = this.game.db;
    const fleets = await fleetsOf(q, charId);
    const squads = await squadronsOf(
      q,
      fleets.map((f) => f.id),
    );
    const commanders = await this.game.db.query<{
      id: number;
      name: string;
      level: number;
      xp: number;
      attack: number;
      defense: number;
      mobility: number;
      logistics: number;
      traits: string[] | string;
      status: CommanderInfo['status'];
    }>(`select * from npc_commander where owner_id = $1 order by id`, [charId]);
    const fleetOf = new Map(fleets.filter((f) => f.commander_id != null).map((f) => [f.commander_id!, f.id]));
    const cmd: CommanderInfo[] = commanders.map((c) => ({
      id: c.id,
      name: c.name,
      level: c.level,
      xp: c.xp,
      attack: c.attack,
      defense: c.defense,
      mobility: c.mobility,
      logistics: c.logistics,
      traits: typeof c.traits === 'string' ? (JSON.parse(c.traits) as string[]) : c.traits,
      status: c.status,
      fleetId: fleetOf.get(c.id) ?? null,
      dailyWage: commanderWageOf(c.level, this.cfg.wagePerLevel),
    }));
    const used = this.totals(squads.map((s) => ({ typeKey: s.type_key, count: s.count })));
    const templates = (await templatesOf(q, charId)).map((t) => ({ id: t.id, name: t.name, squadrons: t.squadrons }));
    const actors = new Map(fleets.map((fleet) => [fleet.id, this.commanderOnDuty(fleet)]));
    const names = await namesOf(q, [...new Set([...actors.values()].filter((id): id is number => id != null))]);
    const listed = fleets.map((f) => {
      const actor = actors.get(f.id);
      return this.fleetInfo(f, squads, actor != null ? names.get(actor) : undefined);
    });
    return {
      fleets: listed,
      commanders: cmd,
      templates,
      limits: await this.limitsOf(q, charId),
      used: { ships: used.ships, strength: used.strength },
      dailyCost: listed.reduce((sum, fleet) => sum + (fleet.rentCurrency === 'coins' ? fleet.dailyRent : 0), 0) + cmd.reduce((s, c) => s + c.dailyWage, 0),
      dailyContribution: listed.reduce((sum, fleet) => sum + (fleet.rentCurrency === 'contribution' ? fleet.dailyRent : 0), 0),
      canHireWithContribution: isNpcFactionKey(await factionOf(this.game).loyaltyOf(charId, q)),
      pool: [],
    };
  }

  /** 按角色串行执行一个带事务的操作，事务提交后推送和通知。 */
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

  /** 校验并锁定自己的舰队。 */
  private async ownFleet(q: Queryable, charId: number, fleetId: unknown): Promise<FleetRow> {
    if (!isInt(fleetId)) bail('INVALID_INPUT', { field: 'fleetId' });
    const f = await fleetById(q, fleetId as number, true);
    if (!f || f.owner_id !== charId) bail('INVALID_INPUT', { field: 'fleetId' });
    return f!;
  }

  /** 规模上限：按爵位档（M4 工程决定 3，势力模块提供；替换 M3 拍板 1 的“伯爵档”临时上限）。 */
  async limitsOf(q: Queryable, charId: number): Promise<{ ships: number; strength: number }> {
    const l = await factionOf(this.game).hireLimitOf(charId, q);
    return { ships: l.ships, strength: l.strength };
  }

  /** 规模上限检查。 */
  private async checkLimits(q: Queryable, charId: number, add: { typeKey: string; count: number }[]): Promise<void> {
    const used = await this.usedBy(q, charId);
    const more = this.totals(add);
    const lim = await this.limitsOf(q, charId);
    if (used.ships + more.ships > lim.ships || used.strength + more.strength > lim.strength) {
      bail('INVALID_INPUT', { reason: 'limit', ships: used.ships, strength: used.strength, maxShips: lim.ships, maxStrength: lim.strength });
    }
  }

  /** 给舰队加船：同型号并进已有中队，没有就新建中队。 */
  private async addShips(q: Queryable, fleetId: number, typeKey: string, count: number, at: number): Promise<void> {
    const squads = await squadronsOf(q, [fleetId]);
    const same = squads.find((s) => s.type_key === typeKey);
    if (same) {
      // 新船满血：已有损伤的合计血量加上新船的满血
      const p = same.hp_pool;
      let hpPool: SquadronRow['hp_pool'] | undefined;
      if (p.shield != null || p.armor != null || p.hull != null) {
        const a = poolOf(this.game, same);
        const b = poolOf(this.game, { type_key: typeKey, count, hp_pool: {} });
        hpPool = { shield: a.shield + b.shield, armor: a.armor + b.armor, hull: a.hull + b.hull };
      }
      const crewService = crewRoster(same.crew_service, same.count, same.crew_grade).concat(crewRoster(null, count, 'recruit'));
      await updateSquadron(q, same.id, { count: same.count + count, hpPool, crewService }, at);
    } else {
      await insertSquadron(q, { fleetId, typeKey, count, crewGrade: 'recruit', at });
    }
  }

  /**
   * 给舰队加船时付首日租金（M6 任务 6）：游戏币舰队按 M3 日租（S10）；贡献雇佣的舰队付“加船后日租 − 加船前日租”
   * （10 点 / 兵力点 / 天，整支舰队最低 100 点，来源 hire）。付不起返回 false 且不改动。
   */
  private async payFirstDay(q: Queryable, charId: number, fleet: FleetRow, add: { typeKey: string; count: number }[], now: number): Promise<{ ok: boolean; cost: number }> {
    if (fleet.rent_currency === 'contribution') {
      const before = this.totals((await squadronsOf(q, [fleet.id])).map((s) => ({ typeKey: s.type_key, count: s.count }))).strength;
      const after = before + this.totals(add).strength;
      const cost = contributionHirePerDay(this.game.pack.nation, after) - contributionHirePerDay(this.game.pack.nation, before);
      return { ok: cost <= 0 || (await factionOf(this.game).spendAvailable(q, charId, cost, 'hire', { type: 'fleet', id: fleet.id })), cost };
    }
    const cost = add.reduce((n, a) => n + (this.offerOf(a.typeKey)?.dailyRent ?? 0) * a.count, 0);
    return { ok: (await addBalance(q, 'character', charId, -cost, RENT_CODE, { type: 'fleet', id: fleet.id }, now)) != null, cost };
  }

  /** 雇佣：扣首日租金（S10；贡献雇佣扣可用贡献），船出现在停靠的空间站。 */
  async recruit(charId: number, p: FleetRecruitPayload): Promise<Fail | FleetInfo> {
    const offer = typeof p?.typeKey === 'string' ? this.offerOf(p.typeKey) : null;
    if (!offer) return { code: 'INVALID_INPUT', params: { field: 'typeKey' } };
    if (!isInt(p.count) || p.count < 1 || p.count > this.cfg.limits.ships) return { code: 'INVALID_INPUT', params: { field: 'count' } };
    if (p.fleetId == null && p.name != null && !validName(p.name)) return { code: 'INVALID_INPUT', params: { field: 'name' } };
    if (p.payWith != null && p.payWith !== 'coins' && p.payWith !== 'contribution') return { code: 'INVALID_INPUT', params: { field: 'payWith' } };
    return this.op(charId, async (q, fx, now) => {
      const { docked } = await whereIs(q, charId);
      if (docked == null) bail('NOT_DOCKED');
      if (!this.hasShipyard(docked!)) bail('NO_PERMISSION', { reason: 'noShipyard' });
      let voucher: ItemRow | undefined;
      if (p.useRookieVoucher === true) {
        if (p.fleetId != null || p.payWith === 'contribution') bail('INVALID_INPUT', { field: 'useRookieVoucher' });
        [voucher] = await q.query<ItemRow>(`select * from item where owner_type='character' and owner_id=$1
          and location_type='hangar' and location_id=$2 and type_key='rookie_hire_week' order by id limit 1 for update`, [charId, docked]);
        if (!voucher) bail('INVALID_INPUT', { reason: 'rookieVoucherMissing' });
      }
      let fleet: FleetRow;
      if (p.fleetId != null) {
        fleet = await this.ownFleet(q, charId, p.fleetId);
        if (fleet.station_id !== docked || fleet.status !== 'docked') bail('INVALID_INPUT', { reason: 'fleetNotHere' });
      } else {
        // 贡献雇佣（工程决定 7）：只给 NPC 势力效忠者
        if (p.payWith === 'contribution' && !isNpcFactionKey(await factionOf(this.game).loyaltyOf(charId, q))) bail('NO_PERMISSION', { reason: 'contributionHireNpcOnly' });
        const n = (await fleetsOf(q, charId)).length + 1;
        fleet = await insertFleet(q, {
          ownerId: charId,
          name: p.name?.trim() || `第 ${n} 舰队`,
          systemId: this.game.map.stations[docked!].systemId,
          stationId: docked!,
          at: now,
          rentPaidUntil: now + (voucher ? 7 : 1) * DAY_MS,
        });
        if (p.payWith === 'contribution') {
          await updateFleet(q, fleet.id, { rent_currency: 'contribution' }, now);
          fleet.rent_currency = 'contribution';
        }
      }
      await this.checkLimits(q, charId, [{ typeKey: p.typeKey, count: p.count }]);
      if (voucher) {
        await this.game.assets.takeFrom(q, voucher, 1, 'MISSION', null, { type: 'fleet', id: fleet.id });
        fx.push(charId, 'inventory');
      } else {
        const pay = await this.payFirstDay(q, charId, fleet, [{ typeKey: p.typeKey, count: p.count }], now);
        if (!pay.ok) bail(fleet.rent_currency === 'contribution' ? 'NOT_ENOUGH_CONTRIBUTION' : 'NOT_ENOUGH_MONEY', { need: pay.cost });
      }
      await this.addShips(q, fleet.id, p.typeKey, p.count, now);
      const hired = await recordRookieActivity(this.game, q, charId, 'hire', fleet.id);
      const formed = p.fleetId == null && await recordRookieActivity(this.game, q, charId, 'fleet', fleet.id);
      if (hired || formed) fx.push(charId, 'missions');
      fx.push(charId, 'military', fleet.rent_currency === 'contribution' ? 'faction' : 'wallet');
      this.changed(fx, charId, fleet.id);
      return (await this.fleetInfoById(q, fleet.id))!;
    });
  }

  /** 解雇整支舰队或中队里的若干艘（不退租金）；交战中不能解雇。 */
  async dismiss(charId: number, p: FleetDismissPayload): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const fleet = await this.ownFleet(q, charId, p?.fleetId);
      if (fleet.status === 'combat') bail('COMBAT_TIMER');
      if (p.squadronId == null) {
        await deleteFleet(q, fleet.id);
      } else {
        const sq = await squadronById(q, p.squadronId);
        if (!sq || sq.fleet_id !== fleet.id) bail('INVALID_INPUT', { field: 'squadronId' });
        const n = p.count ?? sq!.count;
        if (!isInt(n) || n < 1 || n > sq!.count) bail('INVALID_INPUT', { field: 'count' });
        if (n === sq!.count) await deleteSquadron(q, sq!.id);
        else await updateSquadron(q, sq!.id, { count: sq!.count - n, hpPool: scalePool(sq!, sq!.count - n) }, now);
      }
      fx.push(charId, 'military');
      this.changed(fx, charId, fleet.id);
      return null;
    });
  }

  /** 编制调整：改名、在同一星系的舰队之间调船、拆出新舰队。 */
  async organize(charId: number, p: FleetOrganizePayload): Promise<Fail | FleetInfo[]> {
    return this.op(charId, async (q, fx, now) => {
      const touched = new Set<number>();
      if (p?.op === 'rename') {
        const f = await this.ownFleet(q, charId, p.fleetId);
        if (!validName(p.name)) bail('INVALID_INPUT', { field: 'name' });
        await updateFleet(q, f.id, { name: p.name.trim() }, now);
        if (p.name.trim() !== f.name && (await squadronsOf(q, [f.id])).length > 0
          && await recordRookieActivity(this.game, q, charId, 'fleet', f.id)) fx.push(charId, 'missions');
        touched.add(f.id);
      } else if (p?.op === 'moveShips' || p?.op === 'newFleet') {
        if (!isInt(p.fromSquadronId)) bail('INVALID_INPUT', { field: 'fromSquadronId' });
        const sq = await squadronById(q, p.fromSquadronId);
        if (!sq) bail('INVALID_INPUT', { field: 'fromSquadronId' });
        const from = await this.ownFleet(q, charId, sq!.fleet_id);
        if (!isInt(p.count) || p.count < 1 || p.count > sq!.count) bail('INVALID_INPUT', { field: 'count' });
        if (!idle(from)) bail('INVALID_INPUT', { reason: 'fleetBusy' });
        let to: FleetRow;
        if (p.op === 'newFleet') {
          if (!validName(p.name)) bail('INVALID_INPUT', { field: 'name' });
          to = await insertFleet(q, { ownerId: charId, name: p.name.trim(), systemId: from.system_id, stationId: from.station_id, at: now, rentPaidUntil: from.rent_paid_until });
          await updateFleet(q, to.id, { status: from.status, tactics: from.tactics, rent_currency: from.rent_currency }, now);
        } else {
          to = await this.ownFleet(q, charId, p.toFleetId);
          if (to.id === from.id) bail('INVALID_INPUT', { field: 'toFleetId' });
          if (!idle(to) || to.system_id !== from.system_id || to.station_id !== from.station_id) bail('INVALID_INPUT', { reason: 'notTogether' });
        }
        const moved = scalePool(sq!, p.count);
        const roster = crewRoster(sq!.crew_service, sq!.count, sq!.crew_grade);
        const movedCrew = roster.splice(roster.length - p.count);
        const movedDrones = sq!.drone_stock ? squadronDroneRoster(sq!).slice(-p.count) : undefined;
        if (p.count === sq!.count) await deleteSquadron(q, sq!.id);
        else await updateSquadron(q, sq!.id, { count: sq!.count - p.count, hpPool: scalePool(sq!, sq!.count - p.count), crewService: roster }, now);
        const same = (await squadronsOf(q, [to.id])).find((s) => s.type_key === sq!.type_key);
        if (same) {
          const a = poolOf(this.game, same);
          const b = moved ?? poolOf(this.game, { ...sq!, count: p.count });
          const crewService = crewRoster(same.crew_service, same.count, same.crew_grade).concat(movedCrew);
          const droneStock = same.drone_stock || movedDrones
            ? squadronDroneRoster(same).concat(movedDrones ?? Array<null>(p.count).fill(null)) : undefined;
          await updateSquadron(q, same.id, { count: same.count + p.count, hpPool: { shield: a.shield + b.shield!, armor: a.armor + b.armor!, hull: a.hull + b.hull! }, crewService, droneStock }, now);
        } else {
          await insertSquadron(q, { fleetId: to.id, typeKey: sq!.type_key, count: p.count, crewGrade: sq!.crew_grade, crewService: movedCrew, droneStock: movedDrones, hpPool: moved, at: now });
        }
        if (await recordRookieActivity(this.game, q, charId, 'fleet', to.id)) fx.push(charId, 'missions');
        touched.add(from.id).add(to.id);
      } else {
        bail('INVALID_INPUT', { field: 'op' });
      }
      fx.push(charId, 'military');
      for (const id of touched) this.changed(fx, charId, id);
      const out: FleetInfo[] = [];
      for (const id of touched) {
        const info = await this.fleetInfoById(q, id);
        if (info) out.push(info);
      }
      return out;
    });
  }

  async saveTemplate(charId: number, p: FleetTemplateSavePayload): Promise<Fail | { templateId: number }> {
    if (!validName(p?.name)) return { code: 'INVALID_INPUT', params: { field: 'name' } };
    if (!Array.isArray(p.squadrons) || p.squadrons.length === 0) return { code: 'INVALID_INPUT', params: { field: 'squadrons' } };
    for (const s of p.squadrons) {
      if (!this.offerOf(s?.typeKey) || !isInt(s.count) || s.count < 1) return { code: 'INVALID_INPUT', params: { field: 'squadrons' } };
    }
    const t = this.totals(p.squadrons);
    const lim = await this.limitsOf(this.game.db, charId);
    if (t.ships > lim.ships || t.strength > lim.strength) return { code: 'INVALID_INPUT', params: { reason: 'limit' } };
    return this.op(charId, async (q, fx, now) => {
      const id = await saveTemplate(q, { id: p.templateId, ownerId: charId, name: p.name.trim(), squadrons: p.squadrons.map((s) => ({ typeKey: s.typeKey, count: s.count })), at: now });
      if (id == null) bail('INVALID_INPUT', { field: 'templateId' });
      fx.push(charId, 'military');
      return { templateId: id! };
    });
  }

  /** 按模板补齐（缺多少雇多少，扣首日租金），并记住模板供自动补员。 */
  async applyTemplate(charId: number, p: FleetTemplateApplyPayload): Promise<Fail | FleetInfo> {
    return this.op(charId, async (q, fx, now) => {
      const fleet = await this.ownFleet(q, charId, p?.fleetId);
      const tpl = (await templatesOf(q, charId)).find((t) => t.id === p.templateId);
      if (!tpl) bail('INVALID_INPUT', { field: 'templateId' });
      if (fleet.status !== 'docked' || fleet.station_id == null || !this.hasShipyard(fleet.station_id)) bail('NO_PERMISSION', { reason: 'noShipyard' });
      await this.fill(q, fx, charId, fleet, tpl!.squadrons, now, true);
      await updateFleet(q, fleet.id, { template_id: tpl!.id }, now);
      fx.push(charId, 'military', 'wallet');
      this.changed(fx, charId, fleet.id);
      return (await this.fleetInfoById(q, fleet.id))!;
    });
  }

  /** 把舰队补到模板数量；strict 为 false（自动补员）时钱或上限不够就补到能补的为止。返回补进的艘数。 */
  private async fill(q: Queryable, fx: Effects, charId: number, fleet: FleetRow, tpl: { typeKey: string; count: number }[], now: number, strict: boolean): Promise<number> {
    const have = await squadronsOf(q, [fleet.id]);
    let added = 0;
    for (const want of tpl) {
      const cur = have.filter((s) => s.type_key === want.typeKey).reduce((n, s) => n + s.count, 0);
      let need = want.count - cur;
      if (need <= 0) continue;
      const offer = this.offerOf(want.typeKey);
      if (!offer) continue;
      if (!strict) {
        const used = await this.usedBy(q, charId);
        const lim = await this.limitsOf(q, charId);
        need = Math.min(need, lim.ships - used.ships, Math.floor((lim.strength - used.strength) / offer.strength));
        if (need <= 0) continue;
      } else {
        await this.checkLimits(q, charId, [{ typeKey: want.typeKey, count: need }]);
      }
      const pay = await this.payFirstDay(q, charId, fleet, [{ typeKey: want.typeKey, count: need }], now);
      if (!pay.ok) {
        if (strict) bail(fleet.rent_currency === 'contribution' ? 'NOT_ENOUGH_CONTRIBUTION' : 'NOT_ENOUGH_MONEY', { need: pay.cost });
        continue;
      }
      await this.addShips(q, fleet.id, want.typeKey, need, now);
      added += need;
    }
    if (added) fx.push(charId, fleet.rent_currency === 'contribution' ? 'faction' : 'wallet');
    return added;
  }

  async setTactics(charId: number, p: FleetTacticsPayload): Promise<Fail | FleetInfo> {
    const t = p?.tactics ?? {};
    if (t.stance != null && !['aggressive', 'balanced', 'cautious'].includes(t.stance)) return { code: 'INVALID_INPUT', params: { field: 'stance' } };
    if (t.priority != null && !['large', 'small', 'logistics'].includes(t.priority)) return { code: 'INVALID_INPUT', params: { field: 'priority' } };
    if (t.formation != null && !['line', 'wedge', 'sphere', 'spread'].includes(t.formation)) return { code: 'INVALID_INPUT', params: { field: 'formation' } };
    if (t.retreatAt != null && !(typeof t.retreatAt === 'number' && t.retreatAt > 0 && t.retreatAt <= 1)) return { code: 'INVALID_INPUT', params: { field: 'retreatAt' } };
    return this.op(charId, async (q, fx, now) => {
      const fleet = await this.ownFleet(q, charId, p.fleetId);
      const patch: Parameters<typeof updateFleet>[2] = { tactics: { ...fleet.tactics, ...t } };
      if (typeof p.autoReplenish === 'boolean') patch.auto_replenish = p.autoReplenish;
      if (typeof p.ownerOnly === 'boolean') patch.owner_only = p.ownerOnly;
      await updateFleet(q, fleet.id, patch, now);
      fx.push(charId, 'military');
      this.changed(fx, charId, fleet.id);
      return (await this.fleetInfoById(q, fleet.id))!;
    });
  }

  /**
   * 按天收租（M3 拍板 2）：租金到期的舰队扣下一天的租金；钱不够的整支舰队解雇并通知（M3 工程决定 8）。
   * 停机期间到期的，开服后补扣一次（每次只扣一天，下一天到期再扣）。返回解雇的舰队数。
   */
  async collectRent(): Promise<number> {
    const now = this.game.now();
    const due = await fleetsRentDue(this.game.db, now);
    let dismissed = 0;
    for (const f of due) {
      const r = await this.op(f.owner_id, async (q, fx) => {
        const fleet = await fleetById(q, f.id, true);
        if (!fleet || fleet.rent_paid_until > now) return 0;
        const squads = await squadronsOf(q, [fleet.id]);
        // 异常空间用同一舰队行锁保存战损，续租按最近一次正式提交的存活名册收费。
        const deployment = await anomalyFleetDeployment(q, fleet.id);
        const survivors = deployment && new Map(deployment.roster.map((squad) => [squad.id, squad.ships.length]));
        const t = this.totals(squads.map((s) => ({ typeKey: s.type_key, count: survivors ? survivors.get(s.id) ?? 0 : s.count })));
        // 贡献雇佣的舰队（M6 任务 6）：按兵力点扣可用贡献（来源 hire）
        const byContribution = fleet.rent_currency === 'contribution';
        const rent = !t.strength ? 0 : byContribution ? contributionHirePerDay(this.game.pack.nation, t.strength) : t.rent;
        const paid =
          rent === 0 ||
          (byContribution
            ? await factionOf(this.game).spendAvailable(q, fleet.owner_id, rent, 'hire', { type: 'fleet', id: fleet.id })
            : (await addBalance(q, 'character', fleet.owner_id, -rent, RENT_CODE, { type: 'fleet', id: fleet.id }, now)) != null);
        if (paid) {
          await updateFleet(q, fleet.id, { rent_paid_until: fleet.rent_paid_until + DAY_MS }, now);
          if (rent) fx.push(fleet.owner_id, byContribution ? 'faction' : 'wallet');
          return 0;
        }
        await deleteFleet(q, fleet.id);
        fx.push(fleet.owner_id, 'military');
        fx.note(fleet.owner_id, 'important', byContribution ? `可用贡献不足以支付「${fleet.name}」的日租 ${rent.toLocaleString()} 点，舰队已解雇` : `余额不足以支付「${fleet.name}」的日租 ${rent.toLocaleString()} 币，舰队已解雇`);
        this.changed(fx, fleet.owner_id, fleet.id);
        return 1;
      });
      if (typeof r === 'number') dismissed += r;
    }
    return dismissed;
  }

  /** 自动补员：停在有船坞的空间站、记住了模板的舰队，补到模板数量（钱或上限不够就补到能补的为止）。 */
  async autoReplenish(): Promise<number> {
    let total = 0;
    for (const f of await fleetsToReplenish(this.game.db)) {
      if (!this.hasShipyard(f.station_id!)) continue;
      const r = await this.op(f.owner_id, async (q, fx, now) => {
        const fleet = await fleetById(q, f.id, true);
        if (!fleet || fleet.template_id == null || fleet.status !== 'docked') return 0;
        const tpl = (await templatesOf(q, fleet.owner_id)).find((t) => t.id === fleet.template_id);
        if (!tpl) return 0;
        const n = await this.fill(q, fx, fleet.owner_id, fleet, tpl.squadrons, now, false);
        if (n) {
          fx.push(fleet.owner_id, 'military');
          this.changed(fx, fleet.owner_id, fleet.id);
        }
        return n;
      });
      if (typeof r === 'number') total += r;
    }
    return total;
  }

  /** 提交后发 fleetChanged（挂在 Effects 上：事务回滚时不发）。 */
  private changed(fx: Effects, ownerId: number, fleetId: number): void {
    fx.after(() => void this.game.events.emit('fleetChanged', { ownerId, fleetId }));
  }
}

const idle = (f: FleetRow) => f.status === 'docked' || f.status === 'garrison';

/** 中队的合计血量（空 = 满血按舰型算）。 */
export function poolOf(game: GameServer, s: Pick<SquadronRow, 'type_key' | 'count' | 'hp_pool'>): { shield: number; armor: number; hull: number } {
  const t = hullCombatOf(game.pack, s.type_key);
  return {
    shield: s.hp_pool.shield ?? (t?.shield ?? 0) * s.count,
    armor: s.hp_pool.armor ?? (t?.armor ?? 0) * s.count,
    hull: s.hp_pool.hull ?? (t?.hull ?? 0) * s.count,
  };
}

/** 按艘数比例拆分中队的合计血量（满血中队返回 undefined，保持“空 = 满血”）。 */
function scalePool(s: SquadronRow, n: number): SquadronRow['hp_pool'] | undefined {
  const p = s.hp_pool;
  if (p.shield == null && p.armor == null && p.hull == null) return undefined;
  const k = s.count > 0 ? n / s.count : 0;
  return { shield: Math.round((p.shield ?? 0) * k), armor: Math.round((p.armor ?? 0) * k), hull: Math.round((p.hull ?? 0) * k) };
}
