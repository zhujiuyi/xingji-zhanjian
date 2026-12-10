import type { FactionKey, StationService, StationType } from '@xj/shared/config/types';
import type { StructureFunction } from '@xj/shared/structure/types';
import { playerStationIdOf, structureIdOfStation } from '@xj/shared/formulas/structure';
import { norm, sub } from '@xj/shared/math/vec3';
import { MsgType } from '@xj/shared/protocol/messages';
import type { StationDef, StarMap } from '@xj/shared/world/starMap';
import { bail } from '../asset/assetService';
import { deleteJumpClonesAt } from '../clones/repo';
import { corpOf } from '../corp/index';
import type { Queryable } from '../db/db';
import { pilotedShip } from '../db/repos/shipRepo';
import { addBalance, balanceOf } from '../db/repos/walletRepo';
import { moveMoney } from '../economy/escrow';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { structuresOf } from '../structure/index';
import { STATION_RADIUS, type PlayerStationInfo, type StructureService } from '../structure/structureService';
import { spawnLocator } from '../world/worldInfo';
import * as R from './playerStationRepo';

/**
 * 玩家空间站登记进空间站表（M5 任务 12，工程决定 13）。
 *
 * - 空间站表 = 星图的 `map.stations`（各模块按编号查）。玩家空间站以 61,000,000 + 建筑编号登记成**不可枚举**的条目：
 *   按编号查得到（停靠、离站、资产位置、市场区域、工业、修理都复用现有逻辑），遍历 `Object.values(map.stations)` 时看不到
 *   （任务目的地、撤退港、保留名不受影响）。星图对象由同一进程的多个 GameServer 共用，开服时先清掉别的实例登记的条目。
 * - 服务由空间站类型决定：`pack.stations` 里按“建筑类型 × 运行 / 不运行”登记不可枚举的类型
 *   （运行：修理、克隆、装配，市场 → market，工程中心或精炼厂 → industry；低功率、部署中、拆除中：只停靠和存储，没有服务）。
 *   工程中心、精炼厂、船坞的细分由工业模块用 `playerStationAt` 判断。
 * - 开服时从建筑缓存登记一次；之后按 structureChanged 事件增删；被毁或拆除时清理站内的舰船、军团办公室、订单、作业、克隆基地。
 * - 停靠权限：实时模拟的停靠指令同步校验（StructureSimHost.canDock）；“同势力”权限要角色的效忠势力，按上线和转投事件缓存。
 * - 军团办公室：只能开在有办公室功能、运行中的玩家空间站，不超过该尺寸的办公室上限；租金按业主设置（每周，T 转给业主军团主账户）。
 */

/** 玩家空间站信息（不是玩家空间站或已不存在为 null） */
export function playerStationAt(game: GameServer, stationId: number): PlayerStationInfo | null {
  if (structureIdOfStation(stationId) == null) return null;
  return structuresOf(game).stationInfo(stationId);
}

/** 玩家空间站是否运行中且有某项功能 */
export function stationHas(s: PlayerStationInfo | null, fn: StructureFunction): boolean {
  return !!s && s.state === 'online' && s.functions.includes(fn);
}

const SERVICE_OF: Partial<Record<StructureFunction, StationService>> = {
  repair: 'repair',
  clone: 'clone',
  market: 'market',
  engineering: 'industry',
  refinery: 'industry',
};

/** 空间站类型 key：建筑类型 × 是否运行 */
export const playerStationTypeKey = (typeKey: string, online: boolean): string => `player:${typeKey}:${online ? 'online' : 'off'}`;

function defineHidden<T>(obj: Record<string | number, T>, key: string | number, value: T): void {
  Object.defineProperty(obj, key, { value, enumerable: false, configurable: true, writable: true });
}

/** 每张星图上登记的玩家空间站编号 → 登记它的 GameServer */
const registered = new WeakMap<StarMap, Map<number, GameServer>>();

export class PlayerStationRegistry {
  /** 角色效忠势力缓存（“同势力”停靠权限；上线时读、转投时改） */
  private readonly loyalty = new Map<number, FactionKey | null>();

  constructor(
    private readonly game: GameServer,
    private readonly svc: StructureService,
  ) {}

  private get entries(): Map<number, GameServer> {
    let m = registered.get(this.game.map);
    if (!m) registered.set(this.game.map, (m = new Map()));
    return m;
  }

  /** 开服：清掉其他实例留下的条目，登记全部玩家空间站 */
  syncAll(): void {
    for (const [id, g] of [...this.entries]) {
      if (g === this.game) continue;
      delete (this.game.map.stations as Record<number, StationDef>)[id];
      this.entries.delete(id);
    }
    const live = new Set<number>();
    for (const s of this.svc.playerStations()) {
      this.put(s);
      live.add(s.stationId);
    }
    for (const [id, g] of [...this.entries]) if (g === this.game && !live.has(id)) this.drop(id);
  }

  /** 按建筑缓存刷新一座（没有了就移除） */
  sync(structureId: number): void {
    const s = this.svc.stationInfo(playerStationIdOf(structureId));
    if (s) this.put(s);
    else this.drop(playerStationIdOf(structureId));
  }

  private put(s: PlayerStationInfo): void {
    const online = s.state === 'online';
    const typeKey = playerStationTypeKey(s.typeKey, online);
    const stations = this.game.pack.stations as Record<string, StationType>;
    if (!Object.prototype.hasOwnProperty.call(stations, typeKey)) {
      const services: StationService[] = online ? ['fitting', ...new Set(s.functions.map((f) => SERVICE_OF[f]).filter((x): x is StationService => !!x))] : [];
      defineHidden(stations, typeKey, { key: typeKey, owner: 'independent', model: s.typeKey, radius: STATION_RADIUS[s.size], services,
        realtimeCommand: online && s.functions.includes('shipyard') });
    }
    const planet = this.game.map.planets[s.planetId];
    const out = planet ? sub(s.pos, planet.pos) : { x: 1, y: 0, z: 0 };
    const def: StationDef = { id: s.stationId, systemId: s.systemId, name: s.name, stationType: typeKey, ownerFaction: null, pos: { ...s.pos }, exitDir: norm(out) };
    defineHidden(this.game.map.stations as Record<number, StationDef>, s.stationId, def);
    this.entries.set(s.stationId, this.game);
  }

  private drop(stationId: number): void {
    if (this.entries.get(stationId) !== this.game) return;
    delete (this.game.map.stations as Record<number, StationDef>)[stationId];
    this.entries.delete(stationId);
  }

  // —— 停靠权限 ——

  /** 实时模拟里的停靠校验（同步） */
  canDock(structureId: number, charId: number): boolean {
    const stationId = playerStationIdOf(structureId);
    const s = this.svc.stationInfo(stationId);
    if (!s || this.entries.get(stationId) !== this.game) return false;
    let loyalty: FactionKey | null = null;
    if (s.settings.dockAccess === 'faction') {
      const v = this.loyalty.get(charId);
      if (v === undefined) {
        void this.game.track(this.loadLoyalty(charId));
      } else loyalty = v;
    }
    return this.svc.canDockSync(charId, stationId, loyalty);
  }

  async loadLoyalty(charId: number): Promise<void> {
    this.loyalty.set(charId, await factionOf(this.game).loyaltyOf(charId));
  }

  setLoyalty(charId: number, faction: FactionKey | null): void {
    this.loyalty.set(charId, faction);
  }

  // —— 被毁 / 拆除 ——

  /**
   * 空间站没了（被毁、自毁、拆除完成；建筑模块已销毁站内机库物品）：
   * 停在站里的舰船连同装配和货舱销毁（工程决定 12：残骸未实现，内部物品销毁，流水 DESTROY）；军团办公室和军团仓库物品销毁；
   * 舰体保单作废；本站订单、作业和储存的跳跃克隆清理；克隆基地改回出身势力新手空间站；
   * 停靠在站里的在线角色在克隆基地醒来（没有舰船时补发「启程」）。
   */
  async onLost(structureId: number): Promise<void> {
    const stationId = playerStationIdOf(structureId);
    const now = this.game.now();
    const spawn = spawnLocator(this.game.map);
    const r = await this.game.db.tx(async (q) => {
      const ships = await R.destroyDockedShips(q, stationId, structureId, now, async (shipId) => {
        await this.game.assets.cancelInsurance?.(q, shipId, now);
      });
      await R.removeOffices(q, stationId, structureId, now);
      const orders = await R.closeOrdersAt(q, stationId, structureId, now);
      for (const o of orders) {
        if (!o.is_buy) continue;
        const bal = await balanceOf(q, 'order', o.id);
        if (bal > 0) await moveMoney(q, { ownerType: 'order', ownerId: o.id }, { ownerType: 'character', ownerId: o.character_id }, bal, { type: 'order', id: o.id }, now);
      }
      const jobs = await R.cancelJobsAt(q, stationId, structureId, now);
      const clones = await R.cloneBasesAt(q, stationId);
      for (const c of clones) await R.setCloneBase(q, c.id, spawn(c.origin_faction as FactionKey).stationId, now);
      const dormant = await deleteJumpClonesAt(q, stationId);
      return { ships, dormant, chars: [...ships, ...orders.map((o) => o.character_id), ...jobs, ...clones.map((c) => c.id)] };
    });
    this.drop(stationId);
    for (const charId of new Set(r.chars)) {
      this.game.push(charId, ['inventory', 'ships', 'orders', 'industry', 'wallet']);
      if (r.ships.includes(charId)) this.game.notify(charId, 'urgent', '停靠的玩家空间站已被摧毁，站内的舰船和物品全部损失');
    }
    for (const charId of new Set(r.dormant)) this.game.notify(charId, 'urgent', '储存跳跃克隆的空间站已消失，本站存放的躯体和植入体已经损失');
    for (const [charId, s] of this.game.sessions) {
      if (s.dockedStationId !== stationId) continue;
      await this.game.ensureFreeShip(charId);
      const c = await this.game.characterOf(charId);
      s.shipId = (await pilotedShip(this.game.db, charId))?.id ?? null;
      this.game.enterDocked(s, c.clone_base_station_id);
      s.send(MsgType.DataChanged, { kinds: ['ships', 'inventory'] });
    }
  }

  // —— 军团办公室 ——

  /** 能否在这里开办公室（NPC 空间站不管；玩家空间站要办公室功能、运行中、没到上限） */
  async checkOffice(q: Queryable, stationId: number): Promise<void> {
    const s = playerStationAt(this.game, stationId);
    if (structureIdOfStation(stationId) == null) return;
    if (!s || !stationHas(s, 'office')) bail('INVALID_INPUT', { reason: 'noOffice' });
    const t = this.game.pack.structureTypes[s!.typeKey];
    const limit = t?.officeLimit ?? 0;
    if (t && t.officeLimit !== null && (await R.officeCountAt(q, stationId)) >= limit) bail('INVALID_INPUT', { reason: 'officeLimit', limit });
  }

  /**
   * 玩家空间站的办公室租金（每周，业主设置，T 转给业主军团主账户；本军团的站免租）。
   * 不是玩家空间站返回 null（按 NPC 站收 S15）；付不起返回 false。
   */
  async payRent(q: Queryable, corpId: number, stationId: number, now: number): Promise<boolean | null> {
    if (structureIdOfStation(stationId) == null) return null;
    const s = playerStationAt(this.game, stationId);
    if (!s) return false;
    const rent = Math.max(0, Math.floor(s.settings.officeRent ?? 0));
    if (rent <= 0 || s.ownerCorpId === corpId) return true;
    const ref = { type: 'officeRent', id: s.structureId };
    for (const d of [3, 1]) {
      if ((await addBalance(q, 'corp', corpId, -rent, 'T', ref, now, d)) != null) {
        await addBalance(q, 'corp', s.ownerCorpId, rent, 'T', ref, now, 1);
        return true;
      }
    }
    return false;
  }
}

const regs = new WeakMap<GameServer, PlayerStationRegistry>();

export function playerStationsOf(game: GameServer): PlayerStationRegistry {
  const r = regs.get(game);
  if (!r) throw new Error('玩家空间站登记表未初始化');
  return r;
}

/** structure 模块登记时调用：开服登记、事件增删、停靠校验、办公室挂接 */
export function registerPlayerStations(game: GameServer, svc: StructureService): void {
  const reg = new PlayerStationRegistry(game, svc);
  regs.set(game, reg);
  svc.host.canDock = (e, charId) => reg.canDock(e.structureId, charId);
  game.onBoot('playerStations', async () => reg.syncAll());
  game.events.on('structureChanged', async (e) => {
    if (e.state === 'destroyed' || e.state === 'removed') {
      await reg.onLost(e.structureId);
    } else reg.sync(e.structureId);
  });
  game.events.on('characterOnline', ({ charId }) => reg.loadLoyalty(charId));
  game.events.on('loyaltyChanged', ({ charId, to }) => reg.setLoyalty(charId, to));
  const corp = corpOf(game);
  corp.officeHooks.check = (q, stationId) => reg.checkOffice(q, stationId);
  corp.officeHooks.rent = (q, corpId, stationId, now) => reg.payRent(q, corpId, stationId, now);
}

