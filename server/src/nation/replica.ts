import { FACTIONS, type FactionKey, type ShipClassKey } from '@xj/shared/config/types';
import { strengthOf } from '@xj/shared/formulas/military';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail } from '../asset/assetService';
import { locKey } from '../db/repos/itemRepo';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import type { NationService } from './nationService';
import * as RR from './replicaRepo';
import { putIntoWarehouse, warehouseItemsOfType } from './treasuryRepo';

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
    return c;
  }

  /** 立项 */
  async start(charId: number, shipType: string): Promise<Fail | ReplicaProjectView> {
    return this.n.op(charId, async (q, _fx, now) => {
      const c = await this.requireTech(q, charId);
      const ship = this.game.pack.ships[shipType];
      const cost = ship ? REPLICA_COST[ship.class] : undefined;
      if (!ship || !ship.faction || !(FACTIONS as readonly string[]).includes(ship.faction) || !cost) bail('INVALID_INPUT', { reason: 'notReplicable' });
      if (!this.blueprintOf(shipType)) bail('INVALID_INPUT', { reason: 'noBlueprint' });
      if (await RR.openProjectFor(q, c.faction.id, shipType)) bail('ALREADY_TAKEN', { reason: 'projectExists' });
      const id = await RR.insertProject(q, { factionId: c.faction.id, shipType, source: ship.faction!, dataNeed: cost!.data, instrNeed: cost!.instruments, by: charId, at: now });
      return this.view((await RR.projectById(q, id))!);
    });
  }

  /** 从势力仓库投入研究数据和精密仪器；投满时发仿制型原件 */
  async invest(charId: number, projectId: number): Promise<Fail | ReplicaProjectView> {
    return this.n.op(charId, async (q, _fx, now) => {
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
        const bp = this.blueprintOf(p!.ship_type)!;
        const id = await putIntoWarehouse(q, { factionId: c.faction.id, stationId: station! }, { type_key: bp, packaged: false, bound: true }, 1, false, 'NATION', locKey('replica', p!.id), now);
        await RR.setItemReplica(q, id, c.key);
        this.n.push(c.faction.id, ['warehouse']);
      }
      return this.view((await RR.projectById(q, p!.id))!);
    });
  }

  async list(charId: number): Promise<Fail | { projects: ReplicaProjectView[] }> {
    return this.n.op(charId, async (q) => {
      const c = await this.n.requireMember(q, charId);
      return { projects: (await RR.projectsOf(q, c.faction.id)).map((p) => this.view(p)) };
    });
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
  async canUse(q: Queryable, charId: number, replicaOf: string | null): Promise<boolean> {
    if (!replicaOf) return true;
    const c = await this.n.memberCtx(q, charId);
    return c?.key === replicaOf;
  }
}
