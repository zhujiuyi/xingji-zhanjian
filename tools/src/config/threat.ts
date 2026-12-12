import { existsSync } from 'node:fs';
import { generatedModel } from '../assets/foundry/inventory';
import { join } from 'node:path';
import type { ItemType, NpcLootEntry, NpcLootTable, NpcType, ConfigPack } from '@xj/shared/config/types';
import { maxRunsOf } from '@xj/shared/formulas/industry';
import { Checker } from './content';

const TIERS = [1, 2, 3, 4, 5];
const LOOT_TO_BOUNTY_RATIO = 0.3;
type ThreatContext = Pick<ConfigPack, 'npcs' | 'fittings' | 'ships' | 'modules' | 'items' | 'economy'>;

function tierRange(c: Checker, key: string, row: { minTier?: number; maxTier?: number }): void {
  if (row.minTier !== undefined) c.int(`${key}.minTier`, row.minTier, 1, 5);
  if (row.maxTier !== undefined) c.int(`${key}.maxTier`, row.maxTier, 1, 5);
  if ((row.minTier ?? 1) > (row.maxTier ?? 5)) c.fail(key, '最低等级不能大于最高等级');
}

function checkTactics(c: Checker, key: string, value: NpcType['tactics'], npcs: ConfigPack['npcs']): void {
  if (value === undefined) return;
  const t = c.keys(key, value, [], ['attackRangeM', 'pursueRangeM', 'fleeBelow', 'priority', 'armorRegenPerS', 'corrosion', 'summon', 'pulse', 'alert']);
  for (const field of ['attackRangeM', 'pursueRangeM', 'armorRegenPerS'] as const) {
    if (t[field] !== undefined) c.num(`${key}.${field}`, t[field], 1e-6, 1e7);
  }
  if (t.fleeBelow !== undefined) c.num(`${key}.fleeBelow`, t.fleeBelow, 1e-6, 1);
  if (t.priority !== undefined) c.oneOf(`${key}.priority`, t.priority, ['logistics', 'miners', 'warping', 'small'] as const);
  if (t.corrosion !== undefined) {
    const corrosion = c.keys(`${key}.corrosion`, t.corrosion, ['damagePerS', 'durationS']);
    c.num(`${key}.corrosion.damagePerS`, corrosion.damagePerS, 1e-6, 1e7);
    c.num(`${key}.corrosion.durationS`, corrosion.durationS, 1e-6, 3600);
  }
  if (t.summon !== undefined) {
    const summon = c.keys(`${key}.summon`, t.summon, ['wave'], ['intervalS', 'hpBelow', 'limit']);
    if ((summon.intervalS === undefined) === (summon.hpBelow === undefined)) c.fail(`${key}.summon`, '周期和血量触发条件只能设置一种');
    if (summon.intervalS !== undefined) c.num(`${key}.summon.intervalS`, summon.intervalS, 1, 86400);
    if (summon.hpBelow !== undefined) c.num(`${key}.summon.hpBelow`, summon.hpBelow, 1e-6, 1);
    if (summon.limit !== undefined) c.int(`${key}.summon.limit`, summon.limit, 1, 100);
    c.waveEntries(`${key}.summon.wave`, summon.wave, npcs);
  }
  if (t.pulse !== undefined) {
    const pulse = c.keys(`${key}.pulse`, t.pulse, ['intervalS', 'radiusM', 'damage'], ['energyDrain']);
    c.num(`${key}.pulse.intervalS`, pulse.intervalS, 1, 86400);
    c.num(`${key}.pulse.radiusM`, pulse.radiusM, 1, 1e7);
    if (pulse.energyDrain !== undefined) c.num(`${key}.pulse.energyDrain`, pulse.energyDrain, 0, 1e7);
    const damage = c.keys(`${key}.pulse.damage`, pulse.damage, ['kin', 'therm', 'exp', 'cor']);
    for (const [kind, amount] of Object.entries(damage)) c.num(`${key}.pulse.damage.${kind}`, amount, 0, 1e7);
    if (Object.values(damage).every((n) => n === 0)) c.fail(`${key}.pulse.damage`, '脉冲必须包含一种正伤害');
  }
  if (t.alert !== undefined) {
    const alert = c.keys(`${key}.alert`, t.alert, ['radiusM', 'threshold', 'wave']);
    c.num(`${key}.alert.radiusM`, alert.radiusM, 1, 1e7);
    c.num(`${key}.alert.threshold`, alert.threshold, 1, 1e7);
    c.waveEntries(`${key}.alert.wave`, alert.wave, npcs);
  }
}

function copyRunLimit(item: ItemType, ctx: ThreatContext): number {
  return item.blueprintOf ? maxRunsOf(ctx, item.blueprintOf) : 0;
}

function checkLootEntry(c: Checker, key: string, value: unknown, pool: boolean, ctx: ThreatContext): void {
  const required = pool ? ['typeKey', 'quantity', 'weight'] : ['typeKey', 'quantity'];
  const extra = pool ? ['runs', 'minTier', 'maxTier'] : ['runs'];
  const entry = c.keys(key, value, required, extra);
  const item = c.item(`${key}.typeKey`, entry.typeKey, ctx.items);
  const quantity = c.keys(`${key}.quantity`, entry.quantity, ['min', 'max']);
  const min = c.int(`${key}.quantity.min`, quantity.min, 1, 1e6);
  c.int(`${key}.quantity.max`, quantity.max, min, 1e6);
  if (entry.runs !== undefined && item.category !== 'blueprint') c.fail(`${key}.runs`, '只有蓝图能设置拷贝次数');
  if (item.category === 'blueprint') c.int(`${key}.runs`, entry.runs, 1, copyRunLimit(item, ctx));
  if (pool) {
    c.num(`${key}.weight`, entry.weight, 1e-6, 1e6);
    tierRange(c, key, value as NpcLootEntry);
  }
}

function checkLoot(c: Checker, key: string, loot: NpcLootTable | undefined, ctx: ThreatContext): void {
  if (loot === undefined) return;
  const table = c.keys(key, loot, ['rolls', 'pool'], ['guaranteed']);
  const rolls = c.int(`${key}.rolls`, table.rolls, 0, 20);
  if (!Array.isArray(table.pool) || (rolls > 0 && table.pool.length === 0)) c.fail(`${key}.pool`, '需要与抽取次数配套的选项数组');
  table.pool.forEach((entry, i) => checkLootEntry(c, `${key}.pool[${i}]`, entry, true, ctx));
  if (table.guaranteed !== undefined) {
    if (!Array.isArray(table.guaranteed)) c.fail(`${key}.guaranteed`, '必掉物品必须是数组');
    table.guaranteed.forEach((entry, i) => checkLootEntry(c, `${key}.guaranteed[${i}]`, entry, false, ctx));
  }
}

/** 拷贝按可制造次数占该产品拷贝上限的比例估值，避免把少量次数按原件计价。 */
function expectedStackValue(entry: NpcLootEntry, ctx: ThreatContext): number {
  const item = ctx.items[entry.typeKey];
  const fraction = entry.runs == null ? 1 : entry.runs / copyRunLimit(item, ctx);
  return item.basePrice * fraction * ((entry.quantity.min + entry.quantity.max) / 2);
}

function regularRollChances(unit: NpcType, loot: NpcLootTable, ctx: ThreatContext): number[] {
  return TIERS.map((tier) => {
    const eligible = loot.pool.filter((entry) => tier >= (entry.minTier ?? 1) && tier <= (entry.maxTier ?? 5));
    const weights = eligible.reduce((sum, entry) => sum + entry.weight, 0);
    if (!weights || loot.rolls === 0) return 0;
    const weightedValue = eligible.reduce((sum, entry) => sum + entry.weight * expectedStackValue(entry, ctx), 0);
    const nominalLootValue = loot.rolls * (weightedValue / weights);
    const eliteBountyMultiplier = tier === 5 && unit.crewGrade !== 'elite' ? 2 : 1;
    return Math.min(1, (unit.bounty * eliteBountyMultiplier * LOOT_TO_BOUNTY_RATIO) / nominalLootValue);
  });
}

/** 校验正式原住威胁数据，再为常规单位的整件掉落校准每次抽取概率。 */
export function validateThreats(ctx: ThreatContext, fileOf: (key: string) => string, assetDir?: string): void {
  for (const npc of Object.values(ctx.npcs)) {
    const c = new Checker(fileOf(npc.key));
    const k = npc.key;
    c.keys(k, npc, ['key', 'group', 'kind', 'visual', 'fitting', 'crewGrade', 'behavior', 'bounty'],
      ['gang', 'tactics', 'minTier', 'maxTier', 'boss', 'loot', 'eliteLoot', 'durabilityScale']);
    if (npc.durabilityScale !== undefined && (npc.kind !== 'ship' || !Number.isFinite(npc.durabilityScale) || npc.durabilityScale <= 0)) {
      c.fail(`${k}.durabilityScale`, '舰船耐久倍率必须为正数');
    }
    c.oneOf(`${k}.group`, npc.group, ['unflagged', 'keeper', 'swarm'] as const);
    c.oneOf(`${k}.kind`, npc.kind, ['ship', 'structure', 'fighter'] as const);
    c.oneOf(`${k}.crewGrade`, npc.crewGrade, ['recruit', 'regular', 'veteran', 'elite'] as const);
    c.oneOf(`${k}.behavior`, npc.behavior, ['raider', 'tackler', 'brawler', 'ranged', 'repair', 'electronic', 'summoner', 'guard'] as const);
    if (npc.gang !== undefined) {
      if (npc.group !== 'unflagged') c.fail(`${k}.gang`, '团伙只属于无旗者');
      c.oneOf(`${k}.gang`, npc.gang, ['redCrow', 'brokenAnchor', 'ashBrotherhood'] as const);
    }
    if (npc.boss !== undefined) c.bool(`${k}.boss`, npc.boss);
    c.int(`${k}.bounty`, npc.bounty, 0, Number.MAX_SAFE_INTEGER);
    tierRange(c, k, npc);
    const visual = c.str(`${k}.visual`, npc.visual);
    const folder = npc.kind === 'structure' ? '场景物体' : '舰船';
    if (assetDir && !generatedModel(folder, visual) && !existsSync(join(assetDir, folder, `${visual}.glb`))) c.fail(`${k}.visual`, `找不到模型 ${folder}/${visual}.glb`);
    const fitting = c.str(`${k}.fitting`, npc.fitting);
    if (!ctx.fittings[fitting]) c.fail(`${k}.fitting`, `引用了不存在的装配 “${fitting}”`);
    checkTactics(c, `${k}.tactics`, npc.tactics, ctx.npcs);
    checkLoot(c, `${k}.loot`, npc.loot, ctx);
    checkLoot(c, `${k}.eliteLoot`, npc.eliteLoot, ctx);
    if (!npc.boss && npc.loot) npc.loot = { ...npc.loot, rollChanceByTier: regularRollChances(npc, npc.loot, ctx) };
  }
}
