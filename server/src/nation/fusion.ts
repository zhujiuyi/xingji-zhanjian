import { replicaHullTier } from '@xj/shared/formulas/fusion';
import { researchDataFunding } from '@xj/shared/formulas/nation';
import type { FusionConfig, FusionDesign, FusionListView, FusionProjectView, FusionResearchRequest, FusionResearchResult } from '@xj/shared/nation/fusion';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { locKey } from '../db/repos/itemRepo';
import type { ItemRow } from '../db/rows';
import type { GameServer } from '../game';
import type { NationService } from './nationService';
import { factionById } from './nationServiceRepo';
import { REPLICA_COST, researchDataOf } from './replica';
import { setItemReplica } from './replicaRepo';
import { FACTION_HANGAR, FACTION_OWNER, putIntoWarehouse } from './treasuryRepo';

type Stock = ItemRow & { replica_of: string | null; is_original: boolean };
type Design = Omit<FusionProjectView, 'materials' | 'researched'> & { inputs: Record<string, number>; fundedInputs: Record<string, number> };

/** 势力科技在一个事务内核对并消耗原件与材料，产品仍是所属势力的原件。 */
export class FusionService {
  constructor(
    private readonly game: GameServer,
    private readonly nation: NationService,
    private readonly config?: FusionConfig,
  ) {}

  async list(charId: number): Promise<Fail | FusionListView> {
    return this.nation.op(charId, async (q) => {
      const member = await this.nation.requireMember(q, charId);
      const station = this.nation.warehouseStationOf(member.faction);
      const canResearch = (member.leader || member.posts.includes('tech')) && station != null && member.faction.core_destroyed_at == null;
      const designs = Object.entries(this.config?.designs ?? {}).map(([hull, design]) => this.design(hull, design));
      const keys = [...new Set(designs.flatMap((d) => [...Object.keys(d.inputs), ...d.originals.map((original) => original.blueprint)]))];
      const stock = station == null ? [] : await this.stock(q, member.faction.id, station, keys);
      const researched = await this.researched(q, member.key, designs.map((d) => d.blueprint));
      return { canResearch, projects: designs.map(({ inputs, fundedInputs, ...design }) => ({
        ...design,
        originals: [
          { ...design.originals[0], itemId: this.original(stock, design.originals[0].blueprint, member.key)?.id ?? null },
          { ...design.originals[1], itemId: this.original(stock, design.originals[1].blueprint, member.key)?.id ?? null },
        ],
        materials: Object.entries(inputs).map(([typeKey, need]) => ({ typeKey, need, fundedNeed: fundedInputs[typeKey], have: this.quantity(stock, typeKey) })),
        researched: researched.has(design.blueprint),
      })) };
    });
  }

  async research(charId: number, request: FusionResearchRequest): Promise<Fail | FusionResearchResult> {
    const ids = request?.originalIds;
    if (!Array.isArray(ids) || ids.length !== 2 || !ids.every((id) => Number.isSafeInteger(id) && id > 0) || ids[0] === ids[1]) {
      return { code: 'INVALID_INPUT', params: { reason: 'twoReplicaOriginals' } };
    }
    const configured = typeof request.hull === 'string' && Object.hasOwn(this.config?.designs ?? {}, request.hull) ? this.config!.designs[request.hull] : null;
    if (!configured) return { code: 'INVALID_INPUT', params: { reason: 'unknownFusionHull' } };
    const design = this.design(request.hull, configured);
    const usePool = request.useContributionPool === true;
    const inputs = usePool ? design.fundedInputs : design.inputs;
    const result = await this.nation.op(charId, async (q, _fx, now) => {
      const initial = await this.nation.requireMember(q, charId);
      const faction = await factionById(q, initial.faction.id, true);
      if (faction?.status !== 'active') return bail('NO_PERMISSION', { reason: 'notNationMember' });
      const member = await this.nation.requireMember(q, charId);
      if (member.faction.id !== faction.id || (!member.leader && !member.posts.includes('tech'))) bail('NO_PERMISSION', { reason: 'notTech' });
      const station = this.nation.warehouseStationOf(faction);
      if (station == null || faction.core_destroyed_at != null) return bail('NO_PERMISSION', { reason: 'noResearchFacility' });
      if ((await this.researched(q, member.key, [design.blueprint])).has(design.blueprint)) bail('ALREADY_TAKEN', { reason: 'fusionResearched' });

      const keys = [...design.originals.map((original) => original.blueprint), ...Object.keys(inputs)];
      const stock = await this.stock(q, faction.id, station, keys, true);
      const [first, second] = design.originals.map(({ blueprint }) => this.original(stock, blueprint, member.key, ids));
      if (!first || !second) return bail('INVALID_INPUT', { reason: 'twoReplicaOriginals' });
      for (const [typeKey, need] of Object.entries(inputs)) {
        const have = this.quantity(stock, typeKey);
        if (have < need) return bail('INVALID_INPUT', { reason: 'materials', typeKey, need, have });
      }

      const blueprintItemId = await putIntoWarehouse(q, { factionId: faction.id, stationId: station },
        { type_key: design.blueprint, packaged: false, bound: true }, 1, false, 'NATION', null, now);
      await setItemReplica(q, blueprintItemId, member.key);
      const ref = { type: 'fusion', id: blueprintItemId };
      if (usePool) await this.nation.spendProjectPool(q, member, design.poolCost, { type: 'fusion', id: blueprintItemId });
      const destination = locKey('fusion', blueprintItemId);
      for (const item of [first, second]) await this.game.assets.takeFrom(q, item, 1, 'NATION', destination, ref);
      for (const [typeKey, required] of Object.entries(inputs)) {
        let remaining = required;
        for (const stack of stock) {
          if (remaining === 0) break;
          if (stack.type_key !== typeKey || stack.bound || stack.replica_of != null) continue;
          const quantity = Math.min(remaining, stack.quantity);
          await this.game.assets.takeFrom(q, stack, quantity, 'NATION', destination, ref);
          remaining -= quantity;
        }
      }
      return { factionId: faction.id, hull: design.hull, blueprintItemId };
    });
    if ('code' in result) return result;
    this.nation.push(result.factionId, usePool ? ['warehouse', 'pool'] : ['warehouse']);
    return { hull: result.hull, blueprintItemId: result.blueprintItemId };
  }

  private design(hull: string, design: FusionDesign): Design {
    const output = this.game.pack.ships[hull];
    const blueprintOf = (key: string) => Object.values(this.game.pack.items).find((item) => item.blueprintOf === key)?.key;
    const blueprint = blueprintOf(hull);
    const inputs = { ...this.config!.researchMaterials };
    const parent = (component: FusionDesign['components'][number]) => {
      const ship = this.game.pack.ships[component.hull];
      const original = blueprintOf(component.hull);
      const data = ship && REPLICA_COST[ship.class]?.data;
      if (!ship?.faction || !ship.route || !original || !data || replicaHullTier(ship.class) !== replicaHullTier(output.class)) {
        throw new Error(`融合舰型 ${hull} 的来源 ${component.hull} 配置无效`);
      }
      const resource = researchDataOf(ship.faction);
      inputs[resource] = (inputs[resource] ?? 0) + Math.ceil(data * this.config!.researchDataFraction);
      return { hull: ship.key, faction: ship.faction, route: ship.route, blueprint: original, itemId: null };
    };
    if (!output || !blueprint) throw new Error(`融合舰型 ${hull} 缺少配置或原件`);
    const originals: Design['originals'] = [parent(design.components[0]), parent(design.components[1])];
    if (originals[0].faction === originals[1].faction) throw new Error(`融合舰型 ${hull} 的来源势力必须不同`);
    const fundedInputs = { ...inputs };
    let poolCost = 0;
    for (const original of originals) {
      const key = researchDataOf(original.faction);
      const funding = researchDataFunding(this.nation.cfg.publicProjects, inputs[key]);
      fundedInputs[key] = funding.remaining;
      poolCost += funding.points;
    }
    return { hull, shipClass: output.class, blueprint, originals, inputs, fundedInputs, poolCost };
  }

  private original(stock: Stock[], blueprint: string, faction: string, ids?: number[]): Stock | undefined {
    return stock.find((item) => item.type_key === blueprint && item.replica_of === faction && item.bound
      && item.is_original && item.quantity === 1 && (!ids || ids.includes(item.id)));
  }

  private quantity(stock: Stock[], typeKey: string): number {
    return stock.reduce((sum, item) => item.type_key === typeKey && !item.bound && item.replica_of == null ? sum + item.quantity : sum, 0);
  }

  private stock(q: Queryable, factionId: number, station: number, keys: string[], lock = false): Promise<Stock[]> {
    if (!keys.length) return Promise.resolve([]);
    return q.query<Stock>(`select i.*,coalesce(b.is_original,true) as is_original
      from item i left join blueprint b on b.item_id=i.id where i.owner_type=$1 and i.owner_id=$2 and i.location_type=$3
      and i.location_id=$4 and i.type_key=any($5::text[]) order by i.id${lock ? ' for update of i' : ''}`,
    [FACTION_OWNER, factionId, FACTION_HANGAR, station, keys]);
  }

  private async researched(q: Queryable, faction: string, blueprints: string[]): Promise<Set<string>> {
    if (!blueprints.length) return new Set();
    const rows = await q.query<{ type_key: string }>(`select distinct i.type_key from item i left join blueprint b on b.item_id=i.id
      where i.replica_of=$1 and i.type_key=any($2::text[]) and coalesce(b.is_original,true)`, [faction, blueprints]);
    return new Set(rows.map((row) => row.type_key));
  }
}
