import { canStartRemotely, manufacturingLines, remoteJumps } from '@xj/shared/formulas/industry';
import { rateOf, systemJumps } from '@xj/shared/formulas/market';
import { playerStationIdOf, structureIdOfStation } from '@xj/shared/formulas/structure';
import type { Fail } from '@xj/shared/protocol/errors';
import {
  reactionBatch, type ReactionConfig, type ReactionJobView, type ReactionListView,
  type ReactionQuoteView, type ReactionRecipe, type ReactionStartRequest, type ReactionStationView,
} from '@xj/shared/resource/reactions';
import { AssetError, bail, whereIs } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { addBalance, balanceOf, lockWallets } from '../db/repos/walletRepo';
import type { ItemRow } from '../db/rows';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { FINISHED_JOB_KEEP_MS } from '../industry/jobService';
import { hasIndustry } from '../industry/refineService';
import { skillsOf } from '../skills/index';
import { structuresOf } from '../structure/index';
import type { PlayerStationInfo } from '../structure/structureService';
import { controlOf } from '../territory/control';
import { payCorp, productionTaxSplit, stationLordOf } from '../universe/lordTax';
import { playerStationAt, stationHas } from '../universe/playerStations';
import {
  activeReactionCount, activeReactionStations, cancelStationReactions, dueReactions, finishReaction, insertReaction, listReactions,
  lockReaction, lockStructure, reactionJobView, reactionStacks,
} from './repo';

const DB_MAX_RUNS = 2_147_483_647;

interface Station extends ReactionStationView {
  systemId: number;
  refinery: PlayerStationInfo | null;
}

interface PilotPosition {
  systemId: number | null;
  docked: number | null;
  remoteLevel: number;
}

interface FeePlan {
  recycle: number;
  owner?: { corpId: number; amount: number };
}

interface ReactionPlan {
  quote: ReactionQuoteView;
  fees: FeePlan;
  stacks: ItemRow[];
}

const validId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function materialSlices(stacks: ItemRow[], materials: Record<string, number>): { item: ItemRow; quantity: number }[] {
  const remaining = { ...materials };
  const slices: { item: ItemRow; quantity: number }[] = [];
  for (const item of stacks) {
    const quantity = Math.min(remaining[item.type_key] ?? 0, item.quantity);
    if (!quantity) continue;
    slices.push({ item, quantity });
    remaining[item.type_key] -= quantity;
  }
  return slices;
}

/** 反应与制造占用各自的槽位。开工扣料及设施费，到期交付数量按开工时记录。 */
export class ReactionService {
  constructor(private readonly game: GameServer, private readonly config: ReactionConfig) {}

  private run<T>(charId: number, operation: (q: Queryable) => Promise<T>): Promise<T | Fail> {
    return this.game.assets.queue.run(charId, async () => {
      try { return await this.game.db.tx(operation); }
      catch (error) {
        if (error instanceof AssetError) return error.fail;
        throw error;
      }
    });
  }

  private async position(q: Queryable, charId: number): Promise<PilotPosition> {
    const { docked, ship } = await whereIs(q, charId);
    const systemId = ship?.system_id ?? (docked == null ? null : this.game.map.stations[docked]?.systemId ?? null);
    const remoteLevel = await skillsOf(this.game).levelOf(charId, 'remote_management', q);
    return { systemId, docked, remoteLevel };
  }

  private station(stationId: number): Station | null {
    const base = this.game.map.stations[stationId];
    if (!base) return null;
    const refinery = playerStationAt(this.game, stationId);
    if (structureIdOfStation(stationId) != null ? !stationHas(refinery, 'refinery') : !hasIndustry(this.game, stationId)) return null;
    const band = controlOf(this.game).securityInfo(base.systemId).band;
    return { stationId, name: base.name, systemId: base.systemId, band, kind: refinery ? 'refinery' : 'npc', refinery };
  }

  private range(station: Station, pos: PilotPosition) {
    const { systems } = this.game.map;
    const current = pos.systemId == null ? undefined : systems[pos.systemId];
    const jumps = current ? systemJumps(this.game.map, current.id, station.systemId) : Infinity;
    return { dockedAtStation: pos.docked === station.stationId, jumps, sameRegion: current?.regionId === systems[station.systemId].regionId };
  }

  async list(charId: number): Promise<ReactionListView> {
    const q = this.game.db;
    const pos = await this.position(q, charId);
    const structures = structuresOf(this.game);
    const ids = [...Object.keys(this.game.map.stations).map(Number), ...structures.playerStations().map((station) => station.stationId)];
    const stations: ReactionStationView[] = [];
    for (const id of ids) {
      const station = this.station(id);
      if (!station || !canStartRemotely(this.game.pack.economy, pos.remoteLevel, this.range(station, pos))) continue;
      if (station.refinery && !await structures.canDock(charId, id)) continue;
      stations.push({ stationId: id, name: station.name, kind: station.kind, band: station.band });
    }
    const lines = await this.lines(q, charId);
    const jobs = await listReactions(q, charId, this.game.now() - FINISHED_JOB_KEEP_MS);
    return { stations, jobs: jobs.map(reactionJobView), lines };
  }

  private async lines(q: Queryable, charId: number): Promise<number> {
    const level = await skillsOf(this.game).levelOf(charId, 'manufacturing', q);
    return manufacturingLines(level, this.game.pack.economy);
  }

  private async fees(q: Queryable, station: Station, value: number): Promise<FeePlan> {
    const { refinery, stationId } = station;
    const { economy, structure } = this.game.pack;
    if (refinery) {
      const k = structure.playerStation;
      const ownerRate = Math.max(0, Math.min(k.ownerFeeMax.refinery, refinery.settings.refineryFee ?? 0));
      const amount = rateOf(value, ownerRate);
      return { recycle: rateOf(value, k.systemFee), owner: amount ? { corpId: refinery.ownerCorpId, amount } : undefined };
    }
    const lord = await stationLordOf(this.game, q, stationId);
    const split = productionTaxSplit(this.game, value, rateOf(value, economy.industry.facilityFeeRate), lord);
    return { recycle: split.recycle, owner: lord && split.lord ? { corpId: lord.corpId, amount: split.lord } : undefined };
  }

  private async blocker(q: Queryable, charId: number, recipe: ReactionRecipe, materials: Record<string, number>, available: Record<string, number>, fee: number): Promise<Fail | undefined> {
    const { skill, level } = recipe.requiredSkill;
    const have = await skillsOf(this.game).levelOf(charId, skill, q);
    if (have < level) return { code: 'SKILL_REQUIRED', params: { skill, level, have } };
    const lines = await this.lines(q, charId);
    if (await activeReactionCount(q, charId) >= lines) return { code: 'INVALID_INPUT', params: { reason: 'lines', lines } };
    const missing: Record<string, number> = {};
    for (const [key, need] of Object.entries(materials)) {
      const shortfall = need - (available[key] ?? 0);
      if (shortfall > 0) missing[key] = shortfall;
    }
    if (Object.keys(missing).length) return { code: 'INVALID_INPUT', params: { reason: 'materials', missing } };
    if (await balanceOf(q, 'character', charId) < fee) return { code: 'NOT_ENOUGH_MONEY', params: { need: fee } };
    return undefined;
  }

  private async plan(q: Queryable, charId: number, request: ReactionStartRequest, lock: boolean): Promise<ReactionPlan> {
    const { stationId, product, runs } = request;
    if (!validId(stationId)) return bail('INVALID_INPUT', { field: 'stationId' });
    if (typeof product !== 'string' || !Object.hasOwn(this.config.recipes, product)) return bail('INVALID_INPUT', { field: 'product' });
    if (!validId(runs) || runs > DB_MAX_RUNS) return bail('INVALID_INPUT', { field: 'runs', max: DB_MAX_RUNS });
    const station = this.station(stationId);
    if (!station) return bail('INVALID_INPUT', { reason: 'noReactor' });
    if (station.refinery) {
      if (lock && !await lockStructure(q, station.refinery.structureId, true)) return bail('INVALID_INPUT', { reason: 'noReactor' });
      const loyalty = station.refinery.settings.dockAccess === 'faction' ? await factionOf(this.game).loyaltyOf(charId, q) : null;
      if (!structuresOf(this.game).canDockSync(charId, stationId, loyalty)) return bail('NO_PERMISSION');
    }
    const pos = await this.position(q, charId);
    const range = this.range(station, pos);
    if (!canStartRemotely(this.game.pack.economy, pos.remoteLevel, range)) {
      return bail('OUT_OF_RANGE', { reason: 'remote', jumps: Number.isFinite(range.jumps) ? range.jumps : null, maxJumps: remoteJumps(this.game.pack.economy, pos.remoteLevel) });
    }
    const recipe = this.config.recipes[product];
    if (station.band === 'high' && recipe.tier === 'complex') return bail('INVALID_INPUT', { reason: 'reactionSecurity' });
    const batch = reactionBatch(this.config, recipe, runs, station);
    if (!batch || !Number.isSafeInteger(this.game.now() + batch.timeS * 1000)) return bail('INVALID_INPUT', { field: 'runs' });
    const unitPrice = this.game.pack.items[product]?.basePrice ?? 0;
    if (!(unitPrice > 0)) return bail('INVALID_INPUT', { field: 'product' });
    const value = batch.outputQuantity * unitPrice;
    if (value > Number.MAX_SAFE_INTEGER / 1_000_000) return bail('INVALID_INPUT', { field: 'runs' });
    const fees = await this.fees(q, station, value);
    if (lock) {
      await lockWallets(q, [{ ownerType: 'character', ownerId: charId },
        ...(fees.owner ? [{ ownerType: 'corp', ownerId: fees.owner.corpId }] : [])]);
    }
    const stacks = await reactionStacks(q, charId, stationId, Object.keys(batch.materials), lock);
    const available: Record<string, number> = {};
    for (const item of stacks) available[item.type_key] = (available[item.type_key] ?? 0) + item.quantity;
    const fee = fees.recycle + (fees.owner?.amount ?? 0);
    const blocker = await this.blocker(q, charId, recipe, batch.materials, available, fee);
    return { quote: { product, stationId, runs, ...batch, available, fee, blocker }, fees, stacks };
  }

  quote(charId: number, request: ReactionStartRequest): Promise<ReactionQuoteView | Fail> {
    return this.run(charId, async (q) => (await this.plan(q, charId, request, false)).quote);
  }

  async start(charId: number, request: ReactionStartRequest): Promise<ReactionJobView | Fail> {
    const result = await this.run(charId, async (q) => {
      const { quote, fees, stacks } = await this.plan(q, charId, request, true);
      if (quote.blocker) return bail(quote.blocker.code, quote.blocker.params);
      const take = materialSlices(stacks, quote.materials);
      const now = this.game.now();
      const job = await insertReaction(q, {
        character_id: charId, station_id: quote.stationId, product: quote.product, runs: quote.runs,
        output_quantity: quote.outputQuantity, materials: quote.materials,
        consumed: take.map(({ item, quantity }) => ({ type_key: item.type_key, bound: item.bound, packaged: item.packaged, quantity })),
        fee: quote.fee, started_at: now, ends_at: now + quote.timeS * 1000,
      });
      const ref = { type: 'reaction', id: job.id };
      if (fees.recycle && await addBalance(q, 'character', charId, -fees.recycle, 'S03', ref, now) == null) {
        return bail('NOT_ENOUGH_MONEY', { need: quote.fee });
      }
      if (fees.owner && !await payCorp(q, charId, fees.owner.corpId, fees.owner.amount, ref, now)) {
        return bail('NOT_ENOUGH_MONEY', { need: quote.fee });
      }
      for (const { item, quantity } of take) await this.game.assets.takeFrom(q, item, quantity, 'BUILD_IN', null, ref);
      return reactionJobView(job);
    });
    if (!('code' in result)) this.game.push(charId, result.fee ? ['industry', 'inventory', 'wallet'] : ['industry', 'inventory']);
    return result;
  }

  private stationExists(q: Queryable, stationId: number): Promise<boolean> {
    const structureId = structureIdOfStation(stationId);
    return structureId == null ? Promise.resolve(!!this.game.map.stations[stationId]) : lockStructure(q, structureId);
  }

  async cancel(charId: number, id: number): Promise<null | Fail> {
    if (!validId(id)) return { code: 'INVALID_INPUT', params: { field: 'id' } };
    const result = await this.run(charId, async (q) => {
      const job = await lockReaction(q, id);
      if (!job || job.character_id !== charId) return bail('NO_PERMISSION');
      const now = this.game.now();
      if (job.status !== 'active' || job.ends_at <= now) return bail('INVALID_INPUT', { reason: 'notActive' });
      if (!await this.stationExists(q, job.station_id)) return bail('INVALID_INPUT', { reason: 'noReactor' });
      const hangar = { kind: 'hangar' as const, stationId: job.station_id };
      for (const item of job.consumed) await this.game.assets.putInto(q, charId, item, item.quantity, hangar, 'JOB', `reaction:${job.id}`);
      await finishReaction(q, job.id, 'cancelled', now);
      return null;
    });
    if (result == null) this.game.push(charId, ['industry', 'inventory']);
    return result;
  }

  async completeDue(now = this.game.now()): Promise<number> {
    let delivered = 0;
    for (const ready of await dueReactions(this.game.db, now)) {
      const result = await this.run(ready.character_id, async (q) => {
        const job = await lockReaction(q, ready.id);
        if (!job || job.status !== 'active' || job.ends_at > now) return null;
        if (!await this.stationExists(q, job.station_id)) {
          await finishReaction(q, job.id, 'cancelled', now);
          return { delivered: false, job };
        }
        const hangar = { kind: 'hangar' as const, stationId: job.station_id };
        await this.game.assets.putInto(q, job.character_id, { type_key: job.product, bound: false, packaged: false }, job.output_quantity, hangar, 'BUILD_OUT', `reaction:${job.id}`);
        await finishReaction(q, job.id, 'delivered', now);
        return { delivered: true, job };
      });
      if (!result || 'code' in result) continue;
      const { job } = result;
      this.game.push(job.character_id, result.delivered ? ['industry', 'inventory'] : ['industry']);
      if (!result.delivered) continue;
      delivered++;
      const name = this.game.pack.names[job.product] ?? job.product;
      const text = `反应完成：${name} × ${job.output_quantity}`;
      this.game.notify(job.character_id, 'normal', text);
      void this.game.events.emit('notifyEvent', {
        type: 'jobCompleted', recipients: [{ kind: 'character', id: job.character_id }], title: '反应完成', text, goto: 'window:industry', banner: false,
      });
    }
    return delivered;
  }

  async onStationLost(structureId: number): Promise<void> {
    const affected = await this.game.db.tx((q) => cancelStationReactions(q, playerStationIdOf(structureId), this.game.now()));
    for (const charId of affected) this.game.push(charId, ['industry']);
  }

  async recover(now: number): Promise<void> {
    await this.game.db.tx(async (q) => {
      for (const stationId of await activeReactionStations(q)) {
        if (!await this.stationExists(q, stationId)) await cancelStationReactions(q, stationId, now);
      }
    });
    await this.completeDue(now);
  }
}
