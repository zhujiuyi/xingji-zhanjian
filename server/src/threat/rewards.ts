import type { LootEntry, NpcLootTable, NpcType } from '@xj/shared/config/types';
import type { Queryable } from '../db/db';
import { type CargoDrop, grantCargoDrop } from '../exploration/loot';
import type { GameServer } from '../game';

export interface ThreatRecipient {
  charId: number;
  shipId: number;
  weight: number;
}

interface ThreatLootRequest {
  npcKey: string;
  tier: number;
  elite?: boolean;
  multiplier: number;
  recipients: ThreatRecipient[];
  rng: () => number;
  now: number;
  siteLoot?: LootEntry[];
}

function pickWeighted<T extends { weight: number }>(values: T[], rng: () => number): T {
  let draw = rng() * values.reduce((sum, e) => sum + e.weight, 0);
  return values.find((e) => (draw -= e.weight) < 0) ?? values[values.length - 1];
}

/** 不可拆的奖励按参战贡献抽收件人，额外的分数件数按概率取整。 */
export function rollThreatLoot(npc: NpcType, request: Omit<ThreatLootRequest, 'npcKey' | 'now' | 'recipients'> & { recipients: Pick<ThreatRecipient, 'charId' | 'weight'>[] }): (CargoDrop & { charId: number })[] {
  const { tier, multiplier, siteLoot, rng } = request;
  let table: NpcLootTable | undefined = request.elite && npc?.eliteLoot ? npc.eliteLoot : npc?.loot;
  if (siteLoot?.length) {
    if (!npc?.boss) table = { rolls: 1, pool: siteLoot };
    else if (table) table = { ...table, pool: [...table.pool, ...siteLoot] };
  }
  const pilots = request.recipients.filter((p) => p.weight > 0);
  if (!table || !pilots.length) return [];
  const pool = table.pool.filter((e) => tier >= (e.minTier ?? 1) && tier <= (e.maxTier ?? Infinity));
  const entries = [...(table.guaranteed ?? [])];
  const chance = table.rollChanceByTier?.[tier - 1] ?? 1;
  for (let i = 0; pool.length && i < table.rolls; i++) {
    if (chance >= 1 || rng() < chance) entries.push(pickWeighted(pool, rng));
  }
  const drops: (CargoDrop & { charId: number })[] = [];
  for (const entry of entries) {
    const scaled = (entry.quantity.min + Math.floor(rng() * (entry.quantity.max - entry.quantity.min + 1))) * multiplier;
    const whole = Math.floor(scaled);
    const quantity = whole + (scaled > whole && rng() < scaled - whole ? 1 : 0);
    if (!quantity) continue;
    const pilot = pilots.length === 1 ? pilots[0] : pickWeighted(pilots, rng);
    const drop = { charId: pilot.charId, typeKey: entry.typeKey, quantity, ...(entry.runs == null ? {} : { runs: entry.runs }) };
    drops.push(drop);
  }
  return drops;
}

export async function awardThreatLoot(q: Queryable, game: GameServer, request: ThreatLootRequest): Promise<(CargoDrop & { charId: number })[]> {
  const drops = rollThreatLoot(game.pack.npcs[request.npcKey], request);
  for (const drop of drops) {
    const pilot = request.recipients.find((p) => p.charId === drop.charId)!;
    await grantCargoDrop(q, pilot.charId, pilot.shipId, drop, 'NPC_LOOT', request.now);
  }
  return drops;
}
