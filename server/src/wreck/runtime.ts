import { threatRewardMultiplier } from '@xj/shared/formulas/threat';
import { punitiveRewardMult } from '@xj/shared/formulas/war';
import { NPC_FLEET_OWNER_BASE } from '@xj/shared/military/types';
import { mulberry32 } from '@xj/shared/world/systemLayout';
import { randomUUID } from 'node:crypto';
import type { GameServer } from '../game';
import type { KillRecord, StarSystem, StepResult } from '../space/starSystem';
import { rollThreatLoot } from '../threat/rewards';
import { rollNpcFleetLoot, wreckHull, type WreckProduct } from './loot';
import * as R from './repo';
import { WreckScene } from './scene';
import { stopWreckModule } from './sim';
import { WreckService, type WreckCargo } from './wreckService';

export class WreckRuntime {
  readonly service: WreckService;
  readonly scene: WreckScene;
  private readonly epoch = randomUUID();
  private readonly pending = new Map<number, { system: StarSystem; kill: KillRecord; at: number }>();

  constructor(readonly game: GameServer) {
    this.service = new WreckService(game, game.pack.wreck);
    this.scene = new WreckScene(this.service);
  }

  publish(row: R.WreckRow): void {
    this.scene.publish(row);
  }

  async afterStep(sys: StarSystem, step: StepResult): Promise<void> {
    await this.scene.ensure(sys);
    for (const kill of step.kills) {
      if (kill.wreck && !kill.wreck.player && !kill.wreck.noWreck && (!kill.threat || sys.raid)) this.pending.set(kill.shipId, { system: sys, kill, at: this.game.now() });
    }
    await this.settlePending();
    for (const cycle of step.wreckCycles ?? []) {
      const target = sys.wreck(cycle.targetId);
      const ship = sys.ship(cycle.shipId);
      if (!target || target.wreckId !== cycle.wreckId || !ship) continue;
      if (!ship.isPlayerShip && cycle.kind === 'devour') {
        const amount = await this.service.finishNpcDevour(sys, ship, cycle.wreckId, cycle);
        if (amount > 0) {
          ship.hp.armor = Math.min(ship.hpMax.armor, ship.hp.armor + amount);
          step.combat.push({ kind: 'hp', id: ship.id, hp: { ...ship.hp } });
          await this.scene.sync([sys]);
        }
        continue;
      }
      if (ship.owner == null || !ship.isPlayerShip) continue;
      if (cycle.kind === 'tractor') {
        const pos = await this.service.finishTractor(ship.owner, cycle.wreckId, cycle);
        if ('code' in pos) continue;
        target.pos = pos;
        step.motions.push(sys.motionOf(target));
        continue;
      }
      if (cycle.kind === 'devour') {
        const result = await this.service.finishDevour(ship.owner, cycle.wreckId, cycle);
        if ('code' in result) continue;
        ship.hp.armor = Math.min(ship.hpMax.armor, ship.hp.armor + result.armor);
        this.game.notify(ship.owner, 'normal', `吞噬残骸，获得生物质 ×${result.biomass}。`);
        step.combat.push({ kind: 'hp', id: ship.id, hp: { ...ship.hp } });
        await this.scene.sync([sys]);
        continue;
      }
      const result = await this.service.finishSalvage(ship.owner, cycle.wreckId, cycle);
      if (!Array.isArray(result)) {
        if (result.code === 'CARGO_FULL') this.game.notify(ship.owner, 'normal', '货舱容量不足，打捞已停止。');
        const module = ship.modules.find((m) => m.slot === cycle.slot);
        if (module) stopWreckModule(module);
      } else if (result.length) {
        this.announceSalvage(ship.owner, result);
        await this.scene.sync([sys]);
      }
    }
  }

  private announceSalvage(charId: number, products: WreckProduct[]): void {
    const text = products.map((p) => `${this.game.pack.names[p.typeKey] ?? p.typeKey} ×${p.quantity}`).join('、');
    this.game.notify(charId, 'normal', `打捞成功，获得${text}。`);
  }

  private async settlePending(): Promise<void> {
    if (!this.pending.size) return;
    const { pack } = this.game;
    for (const [entityId, { kill, system, at }] of this.pending) {
      const death = kill.wreck!;
      const hull = pack.ships[death.shipTypeKey];
      const npc = death.npcKey ? pack.npcs[death.npcKey] : undefined;
      if (!hull || (npc && npc.kind !== 'ship')) {
        this.pending.delete(entityId);
        continue;
      }
      try {
        const row = await this.game.db.tx(async (q) => {
          const rng = mulberry32((Math.imul(entityId, 1009) ^ at) >>> 0);
          const mult = threatRewardMultiplier(system.rewardBand(), system.rift);
          let cargo: WreckCargo[] = [];
          if (npc && !system.raid && !kill.threat) {
            cargo = rollThreatLoot(npc, { tier: 1, multiplier: mult, rng, recipients: [{ charId: 0, weight: 1 }] });
          } else if (death.victimOwnerId != null && death.victimOwnerId <= -NPC_FLEET_OWNER_BASE) {
            const wave = death.fleetId == null ? undefined : (await R.punitiveWaves(q, [death.fleetId])).get(death.fleetId);
            cargo = rollNpcFleetLoot(this.service.config, pack, wreckHull(hull, death.fitted).size, hull.class, death.fitted,
              mult * (wave == null ? 1 : punitiveRewardMult(pack.war, wave)), rng);
          } else if (!kill.threat && death.victimOwnerId != null) {
            cargo = death.fitted.flatMap((m) => m.slotType !== 'rig' && rng() < this.service.config.intactDropChance ? [{ typeKey: m.key, quantity: 1 }] : []);
          }
          return this.service.createWreck(q, { ...death, systemId: system.layout.systemId, origin: `space:${this.epoch}:${entityId}`, at }, cargo);
        });
        this.pending.delete(entityId);
        if (row && kill.battleTotals) kill.battleTotals.wreckId = row.id;
        if (row) this.publish(row);
      } catch (err) {
        this.game.log(`残骸 ${entityId} 等待重试：${String(err)}`);
      }
    }
  }
}
