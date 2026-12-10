import type { CorpPermission } from '@xj/shared/corp/types';
import {
  moraleOfUnpaid,
  nextSupply,
  NO_SUPPLY_MODS,
  npcPackPriceOf,
  strengthOf,
  supplyConsumption,
  supplyDamageModifiers,
  supplyModsOf,
  wagesPerDayOf,
  type SupplyMods,
} from '@xj/shared/formulas/military';
import { playerStationIdOf, structureIdOfStation } from '@xj/shared/formulas/structure';
import { decodeFleetOwner, type FleetSupplyView, type Morale, type SupplyCoverageView, type SupplySettingsRequest } from '@xj/shared/military/types';
import { playerFactionIdOf, playerFactionKey, type PolityKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { NotifyEventType } from '@xj/shared/notify/types';
import { AssetError, bail } from '../asset/assetService';
import { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import { locKey } from '../db/repos/itemRepo';
import { addBalance, balanceOf, lockWallets } from '../db/repos/walletRepo';
import type { GameServer } from '../game';
import { forwardDocksOf } from '../combatSystems/forwardDocks';
import type { ShipEntity } from '../space/entity';
import { refreshFitted } from '../space/modules';
import { structuresOf } from '../structure/index';
import { controlOf, territoryOf } from '../territory/index';
import { deleteFleet, deleteSquadron, squadronsOf, updateSquadron, type SquadronRow } from './fleetRepo';
import { poolOf } from './fleetService';
import {
  activePlayerFactions,
  allSupplyFleets,
  depotStacks,
  fleetsOfOwner,
  holdersOf,
  playerFactionById,
  polityOfChars,
  postsOf,
  setWageDay,
  structureById,
  supplyFleetById,
  updateSupplyState,
  type SupplyFleetRow,
  type SupplyPatch,
} from './supplyRepo';

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/** 玩家势力里的身份（招募、补给设置、俘虏处置的权限判断用） */
export interface FactionRole {
  factionId: number;
  leader: boolean;
  posts: string[];
  /** 所在军团（属于该玩家势力时）的权限 */
  corpPerms: Set<CorpPermission>;
  /** 所在军团（属于该玩家势力时；M6 任务 6 配额招募用） */
  corpId: number | null;
}

/**
 * 角色在玩家势力里的身份：效忠为 `pf:<编号>` 才算成员；领袖、职务读 player_faction / player_faction_post（骨架约定），
 * 军团权限只在军团属于该势力（corp.faction_key = 势力键）时计入。不是玩家势力成员返回 null。
 */
export async function factionRoleOf(game: GameServer, q: Queryable, charId: number): Promise<FactionRole | null> {
  const p = (await polityOfChars(q, [charId])).get(charId);
  const fid = playerFactionIdOf(p?.polity ?? null);
  if (fid == null) return null;
  const pf = await playerFactionById(q, fid);
  if (!pf || pf.status !== 'active') return null;
  let corpPerms = new Set<CorpPermission>();
  let corpId: number | null = null;
  try {
    const ctx = await territoryOf(game).fiefs.corpCtx(q, charId);
    if (ctx && ctx.corp.faction_key === playerFactionKey(fid)) {
      corpPerms = ctx.perms;
      corpId = ctx.corp.id;
    }
  } catch {
    // 领地模块没有登记（只登记 M3 模块的测试）：不计军团权限
  }
  return { factionId: fid, leader: pf.leader_id === charId, posts: await postsOf(q, fid, charId), corpPerms, corpId };
}

/** 能管理势力舰队（补给仓库、俘虏处置）：领袖、军务、军需，或所在军团有 fleet.command / fleet.build */
export const canManageFleets = (r: FactionRole | null): boolean =>
  !!r && (r.leader || r.posts.includes('military') || r.posts.includes('quartermaster') || r.corpPerms.has('fleet.command') || r.corpPerms.has('fleet.build'));

/**
 * 实时落地时把补给与士气修正写进一艘 NPC 舰船（5.13）：伤害倍率追加为 weaponDamage 修正器（refreshFitted 后仍生效），
 * 维修量倍率写在 supplyRepairMult（space/combat 的维修模块读它）。
 */
export function applySupplyToShip(s: ShipEntity, k: { damage: number; repair: number }): void {
  const mods = supplyDamageModifiers(k.damage);
  if (mods.length) {
    s.skillMods = [...s.skillMods, ...mods];
    refreshFitted(s);
  }
  if (k.repair !== 1) s.supplyRepairMult = k.repair;
}

/** 舰队所有者的势力键：角色 = 效忠；玩家势力 = pf:<编号>；NPC 势力 = 势力 key */
function polityOfOwner(f: Pick<SupplyFleetRow, 'owner_type' | 'owner_id'>, chars: Map<number, { polity: string | null; corpId: number | null }>): string | null {
  if (f.owner_type === 'playerFaction') return playerFactionKey(-f.owner_id);
  if (f.owner_type === 'npcFaction') {
    const o = decodeFleetOwner('npcFaction', f.owner_id);
    return o?.type === 'npcFaction' ? o.faction : null;
  }
  return chars.get(f.owner_id)?.polity ?? null;
}

/**
 * 补给、士气与军饷（M6 任务 8，工程决定 7、10；《舰船装配与战斗设计》5.13，《经济与产业设计》8.3、9.4）：
 * - 每 tickS（600 s）结算所有舰队的补给值：只在远征时扣（交战每分钟 −1%、行军每小时 −2%），否则每小时恢复 20%；
 *   玩家势力舰队按 8.3 从补给仓库（势力仓库 factionHangar）扣燃料棒和标准弹药箱（SUPPLY 流水），物资不足时不再恢复；
 *   雇佣舰队（角色）照算补给但不扣物资；NPC 势力舰队一侧是虚拟账，不扣物资。断供档每小时减员 2%（交战中不减，战后再算）。
 * - 每日维护按舰队（船体 + 装配包）基准价扣军饷 S09（金库不足先扣到 0、记欠款），欠饷天数决定士气，7 天解散。
 * - 修正器 modsOfRow 给数值结算（battle.forceOf）和实时落地（handoff.spawn）共用。
 */
export class SupplyService {
  /** 可替换：玩家势力当前控制的星球数（军饷规模系数用；缺省读控制层） */
  planetsOf: (factionId: number) => number = (fid) => {
    try {
      return controlOf(this.game).planetsOf(playerFactionKey(fid)).length;
    } catch {
      return 0;
    }
  };

  constructor(private readonly game: GameServer) {}

  private get cfg() {
    return this.game.pack.supply;
  }

  /** 补给与士气修正器（只作用于 NPC 舰队；数值结算、实时落地共用；同步、纯计算） */
  modsOfRow(f: { supply: number | string; morale: Morale | string }): SupplyMods {
    const supply = Number(f.supply);
    if (!(supply < 1) && (f.morale ?? 'normal') === 'normal') return NO_SUPPLY_MODS;
    return supplyModsOf(supply, (f.morale ?? 'normal') as Morale, this.cfg);
  }

  /** 己方带船坞的玩家空间站（运行中、有 shipyard 功能、业主军团属于该势力或就是本人军团） */
  private ownShipyard(stationId: number, polity: string | null, corpId: number | null): boolean {
    const sid = structureIdOfStation(stationId);
    if (sid == null) return false;
    let s;
    try {
      s = structuresOf(this.game).cache.get(sid);
    } catch {
      return false;
    }
    if (!s || s.state !== 'online') return false;
    if (!this.game.pack.structureTypes[s.type_key]?.functions.includes('shipyard')) return false;
    return (polity != null && s.corp_faction === polity) || (corpId != null && s.owner_corp_id === corpId);
  }

  private hasSupplyShip(squads: readonly Pick<SquadronRow, 'type_key' | 'count'>[]): boolean {
    return squads.some((s) => s.count > 0 && this.cfg.supplyShipTypes.includes(s.type_key));
  }

  /** 是否在远征（工程决定 10）：不在己方控制的星系、舰队里没有补给舰、不在己方带船坞的玩家空间站 50 km 内（停靠或驻守在站上） */
  expeditionOf(f: Pick<SupplyFleetRow, 'system_id' | 'station_id'> & { id?: number }, polity: string | null, corpId: number | null, squads: Pick<SquadronRow, 'type_key' | 'count'>[]): boolean {
    let own = false;
    try {
      own = polity != null && controlOf(this.game).systemController(f.system_id) === polity;
    } catch {
      own = false;
    }
    if (own) return false;
    if (this.hasSupplyShip(squads)) return false;
    if (f.station_id != null && this.ownShipyard(f.station_id, polity, corpId)) return false;
    if (f.id != null && forwardDocksOf(this.game)?.suppliesFleet(f.id, f.system_id, this.cfg.shipyardRangeM)) return false;
    return true;
  }

  private strengthOfSquads(squads: Pick<SquadronRow, 'type_key' | 'count'>[]): number {
    return squads.reduce((n, s) => n + strengthOf(this.game.pack.ships[s.type_key]?.class ?? 'frigate') * s.count, 0);
  }

  /** （船体 + 装配包）基准价合计（军饷的基数） */
  baseValueOf(squads: Pick<SquadronRow, 'type_key' | 'count'>[]): number {
    return squads.reduce((n, s) => {
      const p = this.game.pack.ships[s.type_key]?.basePrice ?? 0;
      return n + (p + npcPackPriceOf(p)) * s.count;
    }, 0);
  }

  /** 玩家势力每天的军饷（整币；NationView.wagesPerDay 用） */
  async wagesPerDay(q: Queryable, factionId: number): Promise<number> {
    const fleets = await fleetsOfOwner(q, 'playerFaction', -factionId);
    const squads = await squadronsOf(
      q,
      fleets.map((f) => f.id),
    );
    return wagesPerDayOf(this.baseValueOf(squads), this.planetsOf(factionId), this.game.pack.nation.wages);
  }

  /** 玩家势力舰队的补给仓库：设置的空间站，或势力核心所在空间站；没有核心为 null */
  private async depotOf(q: Queryable, f: SupplyFleetRow): Promise<number | null> {
    if (f.supply_depot != null) return f.supply_depot;
    const pf = await playerFactionById(q, -f.owner_id);
    return pf?.core_structure_id != null ? playerStationIdOf(pf.core_structure_id) : null;
  }

  /** 从补给仓库扣 qty 件某物品（SUPPLY 流水），返回实际扣到的数量 */
  private async takeDepot(q: Queryable, factionId: number, stationId: number, typeKey: string, qty: number, fleetId: number): Promise<number> {
    if (qty <= 0) return 0;
    let got = 0;
    for (const it of await depotStacks(q, factionId, stationId, typeKey)) {
      if (got >= qty) break;
      const n = Math.min(Number(it.quantity), qty - got);
      await this.game.assets.takeFrom(q, it, n, 'SUPPLY', locKey('fleet', fleetId), { type: 'fleet', id: fleetId });
      got += n;
    }
    return got;
  }

  /** 断供减员：从血量比例最低的中队开始退出 n 艘（打光的中队删除；舰队打光返回 true） */
  private async attrit(q: Queryable, fleetId: number, n: number, at: number): Promise<boolean> {
    let squads = (await squadronsOf(q, [fleetId])).filter((s) => s.count > 0);
    for (let i = 0; i < n && squads.length; i++) {
      const ratio = (s: SquadronRow) => {
        const p = poolOf(this.game, s);
        const full = poolOf(this.game, { type_key: s.type_key, count: s.count, hp_pool: {} });
        const sum = full.shield + full.armor + full.hull;
        return sum > 0 ? (p.shield + p.armor + p.hull) / sum : 1;
      };
      const worst = [...squads].sort((a, b) => ratio(a) - ratio(b) || a.id - b.id)[0];
      if (worst.count <= 1) {
        await deleteSquadron(q, worst.id);
        squads = squads.filter((s) => s.id !== worst.id);
        continue;
      }
      const p = worst.hp_pool;
      const damaged = p.shield != null || p.armor != null || p.hull != null;
      const k = (worst.count - 1) / worst.count;
      const pool = damaged ? { shield: Math.round((p.shield ?? 0) * k), armor: Math.round((p.armor ?? 0) * k), hull: Math.round((p.hull ?? 0) * k) } : undefined;
      await updateSquadron(q, worst.id, { count: worst.count - 1, hpPool: pool }, at);
      worst.count -= 1;
      if (pool) worst.hp_pool = pool;
    }
    return !squads.some((s) => s.count > 0);
  }

  /** 通知：角色舰队发给所有者；玩家势力舰队发给领袖和军务（notifyEvent，由通知服务落库、合并） */
  async notifyOwner(q: Queryable, fx: Effects, f: Pick<SupplyFleetRow, 'owner_type' | 'owner_id' | 'id' | 'system_id'>, type: NotifyEventType, title: string, text: string): Promise<void> {
    const ids = await this.recipientsOf(q, f.owner_type, f.owner_id);
    for (const id of ids) fx.note(id, type === 'fleetLost' ? 'important' : 'normal', text);
    if (!ids.length) return;
    fx.after(
      () =>
        void this.game.events.emit('notifyEvent', {
          type,
          recipients: ids.map((id) => ({ kind: 'character' as const, id })),
          title,
          text,
          goto: `system:${f.system_id}`,
          data: { fleetId: f.id, systemId: f.system_id },
        }),
    );
  }

  /** 所有者 → 接收通知的角色（角色本人；玩家势力的领袖与军务） */
  async recipientsOf(q: Queryable, ownerType: string, ownerId: number): Promise<number[]> {
    if (ownerType === 'character') return ownerId > 0 ? [ownerId] : [];
    if (ownerType !== 'playerFaction') return [];
    const pf = await playerFactionById(q, -ownerId);
    if (!pf) return [];
    return [...new Set([pf.leader_id, ...(await holdersOf(q, pf.id, ['military']))])];
  }

  /**
   * 结算所有舰队的补给（每 tickS 一次，按 supply_at 幂等；第一次只记时刻不补算）。
   * 返回本次因减员解散的舰队数。
   */
  async settle(now: number = this.game.now()): Promise<number> {
    const db = this.game.db;
    const fleets = await allSupplyFleets(db);
    if (!fleets.length) return 0;
    const squads = await squadronsOf(
      db,
      fleets.map((f) => f.id),
    );
    const byFleet = new Map<number, SquadronRow[]>();
    for (const s of squads) byFleet.set(s.fleet_id, [...(byFleet.get(s.fleet_id) ?? []), s]);
    const chars = await polityOfChars(
      db,
      fleets.filter((f) => f.owner_type === 'character').map((f) => f.owner_id),
    );
    const trivial: number[] = [];
    let lost = 0;
    for (const f of fleets) {
      if (f.supply_at == null || f.supply_at >= now) {
        if (f.supply_at == null) trivial.push(f.id);
        continue;
      }
      const mine = byFleet.get(f.id) ?? [];
      const polity = polityOfOwner(f, chars);
      const expedition = this.expeditionOf(f, polity, chars.get(f.owner_id)?.corpId ?? null, mine);
      // 角色、NPC 舰队在己方领土且满补给：只推进结算时刻
      if (f.owner_type !== 'playerFaction' && !expedition && f.supply >= 1 && !f.starved) {
        trivial.push(f.id);
        continue;
      }
      const r = await this.settleOne(f.id, now, polity, chars.get(f.owner_id)?.corpId ?? null);
      if (r === 'gone') lost++;
    }
    if (trivial.length) await db.query(`update fleet set supply_at = $1 where id = any($2::bigint[])`, [now, trivial]);
    return lost;
  }

  /** 结算一支舰队（事务里加锁重读）。返回 'gone' = 舰队因减员打光 */
  private async settleOne(fleetId: number, now: number, polity: string | null, corpId: number | null): Promise<'ok' | 'gone' | 'skip'> {
    const fx = new Effects();
    const r = await this.game.db.tx(async (q): Promise<'ok' | 'gone' | 'skip'> => {
      const f = await supplyFleetById(q, fleetId, true);
      if (!f || f.supply_at == null || f.supply_at >= now) return 'skip';
      const dtS = (now - f.supply_at) / 1000;
      const mine = (await squadronsOf(q, [f.id])).filter((s) => s.count > 0);
      const expedition = this.expeditionOf(f, polity, corpId, mine);
      const combat = f.status === 'combat';
      const marching = f.status === 'marching' || f.status === 'retreating';
      const patch: SupplyPatch = { supply_at: now };
      let starved = false;
      // 玩家势力舰队：按 8.3 从补给仓库扣燃料棒和弹药（交战或远征按交战档）
      if (f.owner_type === 'playerFaction') {
        const fid = -f.owner_id;
        const use = supplyConsumption(this.strengthOfSquads(mine), dtS, combat || expedition, this.cfg.consumption);
        const debt = { fuel: (f.supply_debt.fuel ?? 0) + use.fuel, ammo: (f.supply_debt.ammo ?? 0) + use.ammo };
        const needFuel = Math.floor(debt.fuel);
        const needBoxes = Math.floor(debt.ammo / this.cfg.ammoPerBox);
        const depot = needFuel > 0 || needBoxes > 0 ? await this.depotOf(q, f) : null;
        const gotFuel = depot != null ? await this.takeDepot(q, fid, depot, this.cfg.fuelItem, needFuel, f.id) : 0;
        const gotBoxes = depot != null ? await this.takeDepot(q, fid, depot, this.cfg.ammoItem, needBoxes, f.id) : 0;
        starved = gotFuel < needFuel || gotBoxes < needBoxes;
        // 扣不到的部分不再追欠（只留小数）；扣到的从累计里减掉
        patch.supply_debt = {
          fuel: starved ? debt.fuel - needFuel : debt.fuel - gotFuel,
          ammo: starved ? debt.ammo - needBoxes * this.cfg.ammoPerBox : debt.ammo - gotBoxes * this.cfg.ammoPerBox,
        };
        patch.starved = starved;
      } else if (f.starved) patch.starved = false;
      const supply = nextSupply(f.supply, { dtS, expedition, combat, marching, starved }, this.cfg);
      patch.supply = supply;
      // 断供减员（5.13：每小时 2%，从血量最低的舰开始）；交战中不减（战斗状态以结算为准），战后接着累计
      const mods = supplyModsOf(supply, f.morale, this.cfg);
      let gone = false;
      if (mods.attritionPerHour > 0 && !combat) {
        const ships = mine.reduce((n, s) => n + s.count, 0);
        const acc = f.attrition_frac + ships * mods.attritionPerHour * (dtS / 3600);
        const n = Math.floor(acc + 1e-9);
        patch.attrition_frac = Math.max(0, acc - n);
        if (n > 0) gone = await this.attrit(q, f.id, n, now);
      } else if (mods.attritionPerHour === 0 && f.attrition_frac !== 0) patch.attrition_frac = 0;
      if (gone) {
        await deleteFleet(q, f.id);
        await this.notifyOwner(q, fx, f, 'fleetLost', '舰队断供解散', `舰队「${f.name}」补给断绝，减员殆尽，已解散`);
        fx.after(() => void this.game.events.emit('fleetChanged', { ownerId: f.owner_id, fleetId: f.id }));
        return 'gone';
      }
      await updateSupplyState(q, f.id, patch, now);
      return 'ok';
    });
    fx.flush(this.game);
    return r;
  }

  /**
   * 每日军饷（工程决定 7；每个玩家势力每天一次，按 player_faction.wage_day 幂等）：
   * 合计各势力舰队的（船体 + 装配包）基准价 × 0.2% × 规模系数，从金库扣（S09）；不足先扣到 0、差额记进欠款，
   * 舰队欠饷天数 +1（付清则清零），按天数设士气，满 7 天解散。返回解散的舰队数。
   * 配额舰队（quota_corp_id，M6 任务 6）由该附庸军团主账户付；军团付不起只影响它自己的配额舰队，不记势力欠款。
   */
  async settleWages(day: number): Promise<number> {
    let disbanded = 0;
    for (const pf0 of await activePlayerFactions(this.game.db)) {
      if (pf0.wage_day != null && pf0.wage_day >= day) continue;
      const fx = new Effects();
      const n = await this.game.db.tx(async (q) => {
        const pf = await playerFactionById(q, pf0.id, true);
        if (!pf || pf.status !== 'active' || (pf.wage_day != null && pf.wage_day >= day)) return 0;
        const now = this.game.now();
        const all = await fleetsOfOwner(q, 'playerFaction', -pf.id);
        // 势力直属舰队一组（金库付），各配额军团一组（军团主账户付）
        const groups = new Map<number | null, SupplyFleetRow[]>();
        for (const f of all) groups.set(f.quota_corp_id, [...(groups.get(f.quota_corp_id) ?? []), f]);
        if (!groups.has(null)) groups.set(null, []);
        let gone = 0;
        let treasuryShort = 0;
        for (const [corpId, fleets] of groups) {
          const squads = await squadronsOf(
            q,
            fleets.map((f) => f.id),
          );
          const total = wagesPerDayOf(this.baseValueOf(squads), this.planetsOf(pf.id), this.game.pack.nation.wages);
          const payer = corpId == null ? { ownerType: 'playerFaction', ownerId: pf.id } : { ownerType: 'corp', ownerId: corpId };
          let paid = 0;
          if (total > 0) {
            await lockWallets(q, [payer]);
            paid = Math.min(total, await balanceOf(q, payer.ownerType, payer.ownerId));
            if (paid > 0) await addBalance(q, payer.ownerType, payer.ownerId, -paid, 'S09', { type: 'wages', id: pf.id }, now);
          }
          const short = total - paid;
          if (corpId == null) treasuryShort = short;
          for (const f of fleets) {
            const unpaid = short > 0 ? f.unpaid_days + 1 : 0;
            const m = moraleOfUnpaid(unpaid, this.game.pack.nation.arrears);
            if (m === 'disband') {
              await deleteFleet(q, f.id);
              await this.notifyOwner(q, fx, f, 'fleetLost', '舰队欠饷解散', `舰队「${f.name}」连续欠饷 ${unpaid} 天，已解散`);
              fx.after(() => void this.game.events.emit('fleetChanged', { ownerId: f.owner_id, fleetId: f.id }));
              gone++;
              continue;
            }
            if (unpaid !== f.unpaid_days || m !== f.morale) await updateSupplyState(q, f.id, { unpaid_days: unpaid, morale: m }, now);
          }
          if (short > 0 && fleets.length) {
            const who = corpId == null ? '势力金库' : '本军团主账户';
            await this.notifyOwner(q, fx, { owner_type: 'playerFaction', owner_id: -pf.id, id: fleets[0].id, system_id: fleets[0].system_id }, 'fundsLow', '军饷不足', `${who}不足以支付今日军饷，欠 ${short.toLocaleString()} 币，部队士气下降`);
          }
        }
        await setWageDay(q, pf.id, day, treasuryShort, now);
        return gone;
      });
      fx.flush(this.game);
      disbanded += n;
    }
    return disbanded;
  }

  /** 一支舰队的补给状态视图 */
  async viewOf(q: Queryable, f: SupplyFleetRow): Promise<FleetSupplyView> {
    const chars = f.owner_type === 'character' ? await polityOfChars(q, [f.owner_id]) : new Map();
    const squads = await squadronsOf(q, [f.id]);
    const polity = polityOfOwner(f, chars);
    return {
      fleetId: f.id,
      supply: f.supply,
      band: supplyModsOf(f.supply, f.morale, this.cfg).band,
      morale: f.morale,
      expedition: this.expeditionOf(f, polity, chars.get(f.owner_id)?.corpId ?? null, squads),
      depotStationId: f.owner_type === 'playerFaction' ? await this.depotOf(q, f) : null,
      unpaidDays: f.unpaid_days,
    };
  }

  /** 角色看得到的补给状态：自己雇佣的舰队 + 所在玩家势力的舰队 */
  async views(charId: number): Promise<FleetSupplyView[]> {
    const q = this.game.db;
    const out: FleetSupplyView[] = [];
    for (const f of await this.visibleFleets(charId)) out.push(await this.viewOf(q, f));
    return out;
  }

  private async visibleFleets(charId: number): Promise<SupplyFleetRow[]> {
    const q = this.game.db;
    const role = await factionRoleOf(this.game, q, charId);
    return [...await fleetsOfOwner(q, 'character', charId), ...(role ? await fleetsOfOwner(q, 'playerFaction', -role.factionId) : [])];
  }

  /** 战略地图区分整星系覆盖、需停驻的船坞及随单舰队移动的补给舰。 */
  async coverage(charId: number): Promise<SupplyCoverageView> {
    const q = this.game.db;
    const context = (await polityOfChars(q, [charId])).get(charId);
    if (!context) return { territories: [], sources: [] };
    const { polity, corpId } = context;
    const territories = polity ? controlOf(this.game).systemsOf(polity as PolityKey) : [];
    const sources = forwardDocksOf(this.game)?.supplySites(charId, this.cfg.shipyardRangeM) ?? [];
    const structures = structuresOf(this.game);
    for (const row of structures.cache.values()) {
      const stationId = playerStationIdOf(row.id);
      if (!this.ownShipyard(stationId, polity, corpId)) continue;
      const station = structures.stationInfo(stationId);
      if (station) sources.push({ kind: 'shipyard', stationId, systemId: station.systemId, name: station.name });
    }
    const fleets = await this.visibleFleets(charId);
    const squads = await squadronsOf(q, fleets.map((f) => f.id));
    for (const fleet of fleets) {
      if (this.hasSupplyShip(squads.filter((s) => s.fleet_id === fleet.id))) {
        sources.push({ kind: 'supplyFleet', fleetId: fleet.id, systemId: fleet.system_id, name: fleet.name });
      }
    }
    return { territories, sources };
  }

  /** SupplySettings（522）：设置玩家势力舰队的补给仓库（势力核心或本势力军团的玩家空间站；null = 默认势力核心） */
  async setDepot(charId: number, p: SupplySettingsRequest): Promise<Fail | FleetSupplyView> {
    if (!isInt(p?.fleetId)) return { code: 'INVALID_INPUT', params: { field: 'fleetId' } };
    if (p.depotStationId != null && !isInt(p.depotStationId)) return { code: 'INVALID_INPUT', params: { field: 'depotStationId' } };
    try {
      return await this.game.db.tx(async (q) => {
        const f = await supplyFleetById(q, p.fleetId, true);
        if (!f || f.owner_type !== 'playerFaction') bail('INVALID_INPUT', { field: 'fleetId' });
        const role = await factionRoleOf(this.game, q, charId);
        if (!role || role.factionId !== -f!.owner_id) bail('NO_PERMISSION', { reason: 'notMember' });
        if (!canManageFleets(role)) bail('NO_PERMISSION', { permission: 'fleet.command' });
        if (p.depotStationId != null) {
          const sid = structureIdOfStation(p.depotStationId);
          const st = sid != null ? await structureById(q, sid) : null;
          if (!st || st.corp_faction !== playerFactionKey(role!.factionId)) bail('INVALID_INPUT', { field: 'depotStationId' });
        }
        await updateSupplyState(q, f!.id, { supply_depot: p.depotStationId ?? null }, this.game.now());
        return this.viewOf(q, { ...f!, supply_depot: p.depotStationId ?? null });
      });
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }
}
