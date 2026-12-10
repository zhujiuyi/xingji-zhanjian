import { FACTIONS, type FactionKey, type ShipClassKey, type ShipType } from '@xj/shared/config/types';
import { moduleSizeAllowed } from '@xj/shared/formulas/fitting';
import { strengthOf } from '@xj/shared/formulas/military';
import { researchDataFunding } from '@xj/shared/formulas/nation';
import { replicaModuleKey, type ReplicaBlueprintView, type ReplicaFinishedItemView } from '@xj/shared/nation/fusion';
import { playerFactionIdOf } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail } from '../asset/assetService';
import { lockItems, locKey } from '../db/repos/itemRepo';
import { finishJob, lockJob, lockJobItems } from '../industry/blueprintRepo';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { moveTechnologyItem, technologyPolity } from './fusionOwnership';
import type { NationService } from './nationService';
import { factionById } from './nationServiceRepo';
import * as RR from './replicaRepo';
import { FACTION_HANGAR, FACTION_OWNER, putIntoWarehouse, warehouseItemsOfType } from './treasuryRepo';

/** 仿制研发的投入（《经济与产业设计》4.5，暂定）：研究数据点数与精密仪器件数；超级航母、泰坦不能仿制 */
export const REPLICA_COST: Partial<Record<ShipClassKey, { data: number; instruments: number }>> = {
  frigate: { data: 500, instruments: 20 },
  destroyer: { data: 1_000, instruments: 40 },
  cruiser: { data: 2_000, instruments: 80 },
  battlecruiser: { data: 4_000, instruments: 150 },
  battleship: { data: 8_000, instruments: 300 },
  carrier: { data: 30_000, instruments: 1_000 },
  dreadnought: { data: 30_000, instruments: 1_000 },
};
export const PRECISION_INSTRUMENT = 'precision_instrument';
/** 某 NPC 势力的研究数据物品（每件 1 点） */
export const researchDataOf = (f: string) => `research_data_${f}`;
/** 攻占 NPC 星球给的研究数据：科研开发等级 × 100；击毁专属舰：兵力点 × 10 */
export const DATA_PER_RES_LEVEL = 100;
export const DATA_PER_KILL_STRENGTH = 10;

export interface ReplicaProjectView {
  id: number;
  shipType: string;
  sourceFaction: string;
  data: { need: number; have: number };
  instruments: { need: number; have: number };
  status: 'open' | 'done' | 'cancelled';
}

/**
 * 玩家势力科技：仿制研发（M6 任务 21，拍板 6；《经济与产业设计》4.5）。
 * - 领袖或科技职务立项：选一种 NPC 势力专属舰（超级航母、泰坦不能仿制），每种同时只有一个项目。
 * - 投入：从势力仓库取该 NPC 势力的研究数据和精密仪器，补到项目上（够多少投多少）；投满后该舰的蓝图原件进势力仓库，
 *   标记为本势力的仿制型（replica_of，绑定不可交易）。
 * - 领袖或科技职务可以把仿制型原件领到自己机库去制造；产品同样带 replica_of、绑定，只限本势力成员驾驶（登舰检查）。
 * - 研究数据来源：攻占 NPC 星球（科研开发等级 × 100）、成员击毁专属舰（兵力点 × 10），直接进势力仓库。
 */
export class ReplicaService {
  constructor(
    private readonly game: GameServer,
    private readonly n: NationService,
  ) {}

  /** 舰型的蓝图物品 key */
  blueprintOf(shipType: string): string | null {
    return Object.values(this.game.pack.items).find((it) => it.blueprintOf === shipType)?.key ?? null;
  }

  private view(p: RR.ReplicaProjectRow): ReplicaProjectView {
    return { id: p.id, shipType: p.ship_type, sourceFaction: p.source_faction, data: { need: p.data_need, have: p.data_in }, instruments: { need: p.instr_need, have: p.instr_in }, status: p.status };
  }

  private async requireTech(q: Queryable, charId: number) {
    const c = await this.n.requireMember(q, charId);
    if (!c.leader && !c.posts.includes('tech')) bail('NO_PERMISSION', { reason: 'notTech' });
    const faction = await factionById(q, c.faction.id, true);
    if (faction?.status !== 'active' || faction.core_destroyed_at != null) return bail('NO_PERMISSION', { reason: 'noResearchFacility' });
    const member = await this.n.requireMember(q, charId);
    if (member.faction.id !== faction.id || (!member.leader && !member.posts.includes('tech'))) return bail('NO_PERMISSION', { reason: 'notTech' });
    return { ...member, faction };
  }

  /** 立项 */
  async start(charId: number, shipType: string, useContributionPool = false): Promise<Fail | ReplicaProjectView> {
    const result = await this.n.op(charId, async (q, _fx, now) => {
      const c = await this.requireTech(q, charId);
      const ship = this.game.pack.ships[shipType];
      const cost = ship ? REPLICA_COST[ship.class] : undefined;
      if (!ship || !ship.faction || ship.npcOnly || !(FACTIONS as readonly string[]).includes(ship.faction) || !cost) bail('INVALID_INPUT', { reason: 'notReplicable' });
      const blueprint = this.blueprintOf(shipType);
      if (!blueprint) return bail('INVALID_INPUT', { reason: 'noBlueprint' });
      if (await RR.openProjectFor(q, c.faction.id, shipType) || await RR.ownsReplicaOriginal(q, c.key, blueprint)) bail('ALREADY_TAKEN', { reason: 'projectExists' });
      const funding = useContributionPool ? researchDataFunding(this.n.cfg.publicProjects, cost!.data) : null;
      const id = await RR.insertProject(q, { factionId: c.faction.id, shipType, source: ship.faction!, dataNeed: funding?.remaining ?? cost!.data, instrNeed: cost!.instruments, by: charId, at: now });
      if (funding) await this.n.spendProjectPool(q, c, funding.points, { type: 'replica', id });
      return { project: this.view((await RR.projectById(q, id))!), factionId: c.faction.id };
    });
    if ('code' in result) return result;
    if (useContributionPool) this.n.push(result.factionId, ['pool']);
    return result.project;
  }

  /** 从势力仓库投入研究数据和精密仪器；投满时发仿制型原件 */
  async invest(charId: number, projectId: number): Promise<Fail | ReplicaProjectView> {
    const result = await this.n.op(charId, async (q, _fx, now) => {
      const c = await this.requireTech(q, charId);
      const p = await RR.projectById(q, projectId, true);
      if (!p || p.faction_id !== c.faction.id || p.status !== 'open') bail('INVALID_INPUT', { reason: 'project' });
      const station = this.n.warehouseStationOf(c.faction);
      if (station == null) bail('INVALID_INPUT', { reason: 'noWarehouse' });
      const ref = { type: 'replica', id: p!.id };
      const take = async (typeKey: string, want: number) => {
        let got = 0;
        for (const it of await warehouseItemsOfType(q, c.faction.id, station!, typeKey)) {
          if (got >= want) break;
          const n = Math.min(it.quantity, want - got);
          await this.game.assets.takeFrom(q, it, n, 'NATION', null, ref);
          got += n;
        }
        return got;
      };
      const dataIn = p!.data_in + (await take(researchDataOf(p!.source_faction), p!.data_need - p!.data_in));
      const instrIn = p!.instr_in + (await take(PRECISION_INSTRUMENT, p!.instr_need - p!.instr_in));
      const done = dataIn >= p!.data_need && instrIn >= p!.instr_need;
      await RR.setProject(q, p!.id, { data_in: dataIn, instr_in: instrIn, ...(done ? { status: 'done', done_at: now } : {}) });
      if (done) {
        const ship = this.game.pack.ships[p!.ship_type];
        await this.grantOriginals(q, c.faction.id, station!, c.key, [ship.key, ...this.equipmentOf(ship)], p!.id, now);
      }
      return { view: this.view((await RR.projectById(q, p!.id))!), factionId: c.faction.id };
    });
    if ('code' in result) return result;
    this.n.push(result.factionId, ['warehouse']);
    return result.view;
  }

  /** 旧版已完成的舰体项目在升级后补齐同级装备原件。 */
  async restoreEquipmentOriginals(): Promise<void> {
    if (!this.game.pack.fusion) return;
    const key = 'm7_replica_equipment_granted';
    await this.game.db.tx(async (q) => {
      const [receipt] = await q.query(`insert into server_state(key,value) values($1,$2) on conflict do nothing returning key`, [key, this.game.now()]);
      if (!receipt) return;
      const rows = await q.query<{ id: number; faction_id: number; ship_type: string }>(`select distinct on (p.faction_id,p.ship_type) p.id,p.faction_id,p.ship_type
        from replica_project p join player_faction f on f.id=p.faction_id where p.status='done' and f.status='active'
        order by p.faction_id,p.ship_type,p.id`);
      for (const row of rows) {
        const ship = this.game.pack.ships[row.ship_type];
        const faction = this.n.byId(row.faction_id);
        const station = faction && this.n.warehouseStationOf(faction);
        if (!ship || station == null) continue;
        await this.grantOriginals(q, row.faction_id, station, `pf:${row.faction_id}`, this.equipmentOf(ship), row.id, this.game.now());
      }
    });
  }

  private equipmentOf(ship: ShipType): string[] {
    return Object.values(this.game.pack.modules).filter((module) => module.route === ship.route && module.rankRequired === ship.rankRequired
      && module.faction === ship.faction && moduleSizeAllowed(ship, module)).map((module) => replicaModuleKey(module.key));
  }

  private async grantOriginals(q: Queryable, factionId: number, stationId: number, polity: string, products: string[], projectId: number, now: number): Promise<void> {
    for (const product of products) {
      const blueprint = this.blueprintOf(product);
      if (!blueprint || await RR.ownsReplicaOriginal(q, polity, blueprint)) continue;
      const id = await putIntoWarehouse(q, { factionId, stationId }, { type_key: blueprint, packaged: false, bound: true },
        1, false, 'NATION', locKey('replica', projectId), now);
      await RR.setItemReplica(q, id, polity);
    }
  }

  async list(charId: number): Promise<Fail | { projects: ReplicaProjectView[]; blueprints: ReplicaBlueprintView[]; finishedItems: ReplicaFinishedItemView[] }> {
    return this.n.op(charId, async (q) => {
      const c = await this.n.requireMember(q, charId);
      const projects = (await RR.projectsOf(q, c.faction.id)).map((p) => this.view(p));
      const rows = await q.query<{ id: number; type_key: string; quantity: number; location_type: string; station_id: number }>(`select i.id,i.type_key,i.quantity,i.location_type,
        coalesce(j.station_id,i.location_id) as station_id from item i left join industry_job j on i.location_type='industry' and i.location_id=j.id
        where i.replica_of=$1 and (i.owner_type='playerFaction' and i.owner_id=$2 and i.location_type=$3
          or i.owner_type='character' and i.owner_id=$4 and i.location_type in ('hangar','industry')) order by i.id`, [c.key, c.faction.id, FACTION_HANGAR, charId]);
      const blueprints: ReplicaBlueprintView[] = rows.flatMap((row) => {
        const product = this.game.pack.items[row.type_key]?.blueprintOf;
        return product ? [{ itemId: row.id, product, stock: row.location_type === FACTION_HANGAR, locked: row.location_type === 'industry', stationId: row.station_id }] : [];
      });
      if (c.leader) {
        // 领袖能看到借给其他成员的原件，以便强制收回（replicaRecall）
        const lent = await q.query<{ id: number; type_key: string; location_type: string; station_id: number; holder_id: number; holder: string }>(`select i.id,i.type_key,i.location_type,
          coalesce(j.station_id,i.location_id) as station_id, i.owner_id as holder_id, ch.name as holder from item i
          left join industry_job j on i.location_type='industry' and i.location_id=j.id join character ch on ch.id=i.owner_id
          where i.replica_of=$1 and i.owner_type='character' and i.owner_id<>$2 and i.location_type in ('hangar','industry') order by i.id`, [c.key, charId]);
        for (const row of lent) {
          const product = this.game.pack.items[row.type_key]?.blueprintOf;
          if (product) blueprints.push({ itemId: row.id, product, stock: false, locked: row.location_type === 'industry', stationId: row.station_id, holder: { charId: row.holder_id, name: row.holder } });
        }
      }
      const core = this.n.warehouseStationOf(c.faction);
      const finishedItems = rows.filter((row) => row.location_type === 'hangar' && row.station_id === core && !this.game.pack.items[row.type_key]?.blueprintOf)
        .map((row) => ({ itemId: row.id, typeKey: row.type_key, quantity: row.quantity }));
      return { projects, blueprints, finishedItems };
    });
  }

  /**
   * 领出（checkout）要领袖或科技职务；退回（return）只要是本势力现任成员、物品在核心空间站自己机库里，
   * 这样科技职务被撤后仍能把借出的原件还回去。
   */
  async moveTechnology(charId: number, itemId: number, checkout: boolean): Promise<Fail | null> {
    if (!Number.isSafeInteger(itemId) || itemId < 1) return { code: 'INVALID_INPUT', params: { field: 'itemId' } };
    const order = await this.n.op(charId, async (q, fx, now) => {
      const c = checkout ? await this.requireTech(q, charId) : await this.n.requireMember(q, charId);
      const station = this.n.warehouseStationOf(c.faction);
      if (station == null) return bail('NO_PERMISSION', { reason: 'noWarehouse' });
      const [item] = await lockItems(q, [itemId]);
      if (!item || technologyPolity(item) !== c.key || !item.bound || (checkout && !this.game.pack.items[item.type_key]?.blueprintOf)) return bail('NO_PERMISSION');
      const input = checkout ? { type: FACTION_OWNER, id: c.faction.id, location: FACTION_HANGAR } : { type: 'character', id: charId, location: 'hangar' };
      if (item.owner_type !== input.type || item.owner_id !== input.id || item.location_type !== input.location || item.location_id !== station) {
        return bail('INVALID_INPUT', { reason: 'replicaBlueprintLocation', stationId: station });
      }
      const destination = checkout ? { ownerType: 'character', ownerId: charId, locationType: 'hangar' as const, locationId: station }
        : { ownerType: FACTION_OWNER, ownerId: c.faction.id, locationType: FACTION_HANGAR, locationId: station };
      await moveTechnologyItem(q, item, destination, 'NATION', now, { type: 'replicaBlueprint', id: item.id });
      fx.push(charId, 'inventory', 'industry');
      return c.faction.id;
    });
    if (typeof order !== 'number') return order;
    this.n.push(order, ['warehouse']);
    return null;
  }

  /** 领袖收回成员借出的本势力蓝图原件（机库里的直接收回；正在作业的先取消作业、材料退回开工站机库）。 */
  async recall(charId: number, itemId: number): Promise<Fail | null> {
    if (!Number.isSafeInteger(itemId) || itemId < 1) return { code: 'INVALID_INPUT', params: { field: 'itemId' } };
    const order = await this.n.op(charId, async (q, fx, now) => {
      const c = await this.n.requireMember(q, charId);
      if (!c.leader) return bail('NO_PERMISSION', { reason: 'notLeader' });
      const station = this.n.warehouseStationOf(c.faction);
      if (station == null || c.faction.core_destroyed_at != null) return bail('NO_PERMISSION', { reason: 'noWarehouse' });
      const [item] = await lockItems(q, [itemId]);
      if (!item || technologyPolity(item) !== c.key || !this.game.pack.items[item.type_key]?.blueprintOf || item.owner_type !== 'character') return bail('NO_PERMISSION');
      if (item.location_type !== 'hangar' && item.location_type !== 'industry') return bail('INVALID_INPUT', { reason: 'replicaBlueprintLocation' });
      const ref = { type: 'replicaRecall', id: item.id };
      if (item.location_type === 'industry') {
        const job = await lockJob(q, item.location_id);
        if (job?.status === 'active') {
          for (const it of await lockJobItems(q, job.id)) {
            if (it.id === item.id) continue;
            await moveTechnologyItem(q, it, { ownerType: 'character', ownerId: job.character_id, locationType: 'hangar', locationId: job.station_id }, 'JOB', now, ref);
          }
          await finishJob(q, job.id, 'cancelled', now);
        }
      }
      await moveTechnologyItem(q, item, { ownerType: FACTION_OWNER, ownerId: c.faction.id, locationType: FACTION_HANGAR, locationId: station }, 'NATION', now, ref);
      fx.push(item.owner_id, 'inventory', 'industry');
      fx.note(item.owner_id, 'important', '势力领袖已收回你借用的势力蓝图原件。');
      return c.faction.id;
    });
    if (typeof order !== 'number') return order;
    this.n.push(order, ['warehouse']);
    return null;
  }

  /** 研究数据进势力仓库（攻占、击毁专属舰时调用，调用方的事务里） */
  async grantData(q: Queryable, factionId: number, source: FactionKey, qty: number, at: number): Promise<boolean> {
    const f = this.n.byId(factionId);
    const station = f ? this.n.warehouseStationOf(f) : null;
    if (station == null || qty <= 0 || !this.game.pack.items[researchDataOf(source)]) return false;
    await putIntoWarehouse(q, { factionId, stationId: station }, { type_key: researchDataOf(source), packaged: false, bound: false }, qty, true, 'NATION', null, at);
    return true;
  }

  /** 击毁专属舰给的研究数据（按舰型的势力分开） */
  killData(losses: { typeKey: string; count: number }[]): Map<FactionKey, number> {
    const m = new Map<FactionKey, number>();
    for (const l of losses) {
      const s = this.game.pack.ships[l.typeKey];
      if (!s?.faction || !(FACTIONS as readonly string[]).includes(s.faction)) continue;
      m.set(s.faction, (m.get(s.faction) ?? 0) + strengthOf(s.class) * DATA_PER_KILL_STRENGTH * l.count);
    }
    return m;
  }

  /** 角色能否驾驶 / 持有某势力的仿制品 */
  async canUse(q: Queryable, charId: number, replicaOf: string | null, tech = false, lock = false): Promise<boolean> {
    if (!replicaOf) return true;
    if (lock) {
      const id = playerFactionIdOf(replicaOf);
      if (id == null || (await factionById(q, id, true))?.status !== 'active') return false;
    }
    const c = await this.n.memberCtx(q, charId);
    return c?.key === replicaOf && (!tech || c.leader || c.posts.includes('tech'));
  }
}
