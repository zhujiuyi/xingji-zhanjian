import { trainingWeekStart } from '@xj/shared/formulas/skills';
import { threatRewardMultiplier } from '@xj/shared/formulas/threat';
import type { RaidLootConfig, RaidTemplateConfig } from '@xj/shared/pve/raidConfig';
import type { RaidRewardView } from '@xj/shared/pve/raidTypes';
import type { Queryable } from '../db/db';
import { createItem } from '../db/repos/itemRepo';
import { addBalance, lockWallets } from '../db/repos/walletRepo';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { skillsOf } from '../skills/index';
import { controlOf } from '../territory/control';
import type { EncounterState } from './encounter';
import { reserveReward, type RaidRow } from './repo';

type Drop = RaidRewardView['drops'][number];

export async function payBounties(game: GameServer, q: Queryable, raid: RaidRow, bounties: ReadonlyMap<number, number>, at: number): Promise<number[]> {
  const actors = [...bounties.keys()].filter((charId) => raid.participants.includes(charId)).sort((a, b) => a - b);
  await lockWallets(q, actors.map((ownerId) => ({ ownerType: 'character', ownerId })));
  for (const charId of actors) {
    const amount = bounties.get(charId)!;
    await addBalance(q, 'character', charId, amount, 'F01', { type: 'raid', id: raid.id }, at);
    if (game.incomeTax) await game.incomeTax(q, charId, amount);
  }
  return actors;
}

function pick<T>(items: readonly T[], weight: (item: T) => number, rng: () => number): T {
  let roll = rng() * items.reduce((sum, item) => sum + weight(item), 0);
  return items.find((item) => (roll -= weight(item)) < 0) ?? items[items.length - 1];
}

function loot(entry: RaidLootConfig): Drop {
  return { typeKey: entry.item, quantity: 1, ...(entry.runs == null ? {} : { runs: entry.runs }) };
}

/** 每位合格玩家得一份宝箱奖励，区域加成产生的额外掉落按伤害和远程维修权重分配。 */
export async function settleClear(game: GameServer, q: Queryable, raid: RaidRow, template: RaidTemplateConfig, state: EncounterState, at: number): Promise<number[]> {
  const week = trainingWeekStart(at);
  const cfg = game.pack.raid;
  const winners: number[] = [];
  const drops = new Map<number, Drop[]>();
  const control = controlOf(game);
  const origin = game.map.systems[raid.system_id];
  const nearbySystems = [raid.system_id, ...origin.gateIds.map((id) => game.map.gates[id].destSystemId)];
  const nearby = new Set(nearbySystems.map((systemId) => control.systemController(systemId)));
  const rng = game.universe.rng;
  for (const charId of [...raid.participants].sort((a, b) => a - b)) {
    if (!(state.scores[charId] > 0) || !raid.return_positions[charId] || !await reserveReward(q, raid, charId, week)) continue;
    winners.push(charId);
    const ref = { type: 'raid', id: raid.id };
    await skillsOf(game).grantPoints(q, charId, cfg.trainingPoints, 'raid', ref);
    const allegiance = await factionOf(game).loyaltyOf(charId, q);
    if (allegiance && nearby.has(allegiance)) await factionOf(game).grantContribution(q, charId, cfg.contribution, 'raid', ref);
    drops.set(charId, [loot(pick(template.loot, (entry) => entry.weight, rng))]);
  }
  if (!winners.length) return winners;
  const bonus = winners.length * (threatRewardMultiplier(control.securityInfo(raid.system_id).band) - 1);
  const extra = Math.floor(bonus) + (bonus % 1 > 0 && rng() < bonus % 1 ? 1 : 0);
  for (let i = 0; i < extra; i++) {
    const charId = pick(winners, (id) => state.scores[id], rng);
    drops.get(charId)!.push(loot(pick(template.loot, (entry) => entry.weight, rng)));
  }
  for (const [charId, items] of drops) {
    await q.query('update raid_reward set drops=$3::jsonb where instance_id=$1 and character_id=$2', [raid.id, charId, JSON.stringify(items)]);
  }
  return winners;
}

export async function grantChest(q: Queryable, charId: number, stationId: number, drops: Drop[], at: number): Promise<void> {
  for (const drop of drops) {
    const item = await createItem(q, { typeKey: drop.typeKey, quantity: drop.quantity, ownerId: charId, locationType: 'hangar', locationId: stationId }, 'RAID_LOOT', at);
    if (drop.runs != null) await q.query('insert into blueprint(item_id,is_original,runs_left) values ($1,false,$2)', [item.id, drop.runs]);
  }
}
