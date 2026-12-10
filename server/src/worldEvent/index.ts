import { MsgType } from '@xj/shared/protocol/messages';
import type { RiftTraverseRequest } from '@xj/shared/pve/worldEventView';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { marketOf } from '../market/index';
import { seedRiftResourceSignals } from '../resource/signals';
import type { StarSystem, StepResult } from '../space/starSystem';
import { InvasionService } from './invasion';
import { OpportunityEvents } from './opportunities';
import { PirateInterdictions } from './pirateInterdiction';
import { RiftService } from './rifts';

class WorldEventService {
  readonly invasions: InvasionService;
  readonly rifts: RiftService;
  readonly opportunities: OpportunityEvents;
  readonly interdictions: PirateInterdictions;

  constructor(readonly game: GameServer) {
    this.invasions = new InvasionService(game);
    this.opportunities = new OpportunityEvents(game);
    this.interdictions = new PirateInterdictions(game);
    this.rifts = new RiftService(game);
    const catalog = game.pack.resourceCatalog;
    if (catalog) this.rifts.seedResources = (q, seed, now) => seedRiftResourceSignals(q, catalog, game.pack.signals, seed, now, game.universe.rng);
  }

  async query(charId = 0, systemId = 0) {
    const result = await this.invasions.query(charId, systemId);
    const opportunities = await this.opportunities.query(this.game.now(), charId);
    return { events: [...result.events, ...opportunities.events], prizes: [...(result.prizes ?? []), ...(opportunities.prizes ?? [])] };
  }

  /** 外部消费者按常规星系编号读取；裂隙没有领土状态。 */
  anomalyTierBonus(systemId: number): number {
    return this.invasions.activeInvasion(systemId) ? this.game.pack.worldEvent.invaded.anomalyTierBonus : 0;
  }

  resourceMultiplier(systemId: number): number {
    const cfg = this.game.pack.worldEvent;
    const invasion = this.invasions.activeInvasion(systemId) ? cfg.invaded.resourceMultiplier : 1;
    return invasion * Math.max(0, 1 - this.invasions.natives.swarmLevel(systemId) * cfg.natives.nestResourceLoss);
  }

  taxMultiplier(systemId: number): number {
    return this.invasions.activeInvasion(systemId) ? this.game.pack.worldEvent.invaded.taxMultiplier : 1;
  }

  /** 该入侵失败地区七天内的 NPC 商人价格、挂单量倍率。 */
  marketModifiers(regionId: number): { price: number; stock: number } {
    const cfg = this.game.pack.worldEvent.raidFailure;
    return this.invasions.natives.hasRaidPenalty(regionId) ? { price: cfg.priceMultiplier, stock: cfg.stockMultiplier } : { price: 1, stock: 1 };
  }

  /** 异常空间模块保留自己的持久化结算；只有无旗者公共异常影响所在星域的威胁度。 */
  async anomalyCleared(systemId: number, group: string, q: Queryable = this.game.db): Promise<void> {
    if (group === 'unflagged') await this.invasions.natives.reduce(q, systemId, this.game.pack.worldEvent.pirates.anomalyReduction);
  }

  async afterStep(sys: StarSystem, step: StepResult): Promise<void> {
    if (sys.rift) return;
    this.interdictions.prune(sys, this.game.now());
    this.invasions.natives.sync(sys);
    await this.invasions.afterStep(sys,step,this.game.now());
    await this.invasions.natives.kills(sys,step.kills,this.game.now());
  }

  async tick(now = this.game.now()): Promise<void> {
    await this.invasions.tick(now);
    await this.rifts.tick(now);
    await this.opportunities.tick(now);
    await marketOf(this.game).npc.applyRaidModifiers();
  }
}

const modules = new WeakMap<GameServer, WorldEventService>();

export function worldEventOf(game: GameServer): WorldEventService {
  const service = modules.get(game);
  if (!service) throw new Error('世界事件模块还没有登记');
  return service;
}

export function register(game: GameServer): void {
  const svc = new WorldEventService(game);
  modules.set(game, svc);
  game.registerHandler(MsgType.WorldEventQuery, async (s) => ({ err: null, payload: await svc.query(s.characterId,s.systemId) }), { readOnly: true });
  game.registerHandler(MsgType.RiftQuery,async(s)=>({err:null,payload:await svc.rifts.query(s.characterId,s.systemId)}),{readOnly:true});
  game.registerHandler(MsgType.RiftTraverse,async(s,p)=>{
    const r=await svc.rifts.traverse(s.characterId,(p as unknown as RiftTraverseRequest).portalId);
    return 'code' in r?{err:r}:{err:null,payload:r};
  });
  game.onBoot('worldEvents',({now})=>svc.tick(now));
  game.scheduler.every('worldEvents',game.pack.worldEvent.tickS*1000,()=>svc.tick());
  game.events.on('characterOnline', ({ charId }) => {
    const session = game.sessions.get(charId);
    if (session) svc.rifts.warnPilot(charId, session.systemId);
  });
  game.events.on('controlChanged',(e)=>{
    if(e.level==='planet' && e.from==null && e.to!=null && e.reason==='expansion') return svc.invasions.restorePlanet(e.targetId,e.to,e.at);
  });
}
