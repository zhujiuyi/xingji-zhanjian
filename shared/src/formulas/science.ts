import { designKey, blueprintType } from '../tech/spec';
import type { ConfigPack, RecipeDef, ShipClassKey } from '../config/types';
import { skillEffectValue } from './skills';

export const SCIENCE_ACTIVITIES = ['researchME', 'researchTE', 'copy', 'invention'] as const;
export type ScienceActivity = (typeof SCIENCE_ACTIVITIES)[number];

/** 《经济与产业设计》4.3，按研究前的效率等级取值。 */
const RESEARCH_COEFFICIENTS = {
  me: [0.5, 0.8, 1.2, 1.7, 2.3, 3.0, 3.8, 4.7, 5.7, 7.0],
  te: [0.4, 0.6, 1.0, 1.4, 1.8, 2.4, 3.0, 3.8, 4.6, 5.6],
};
export const RESEARCH_MAX_LEVEL = RESEARCH_COEFFICIENTS.me.length;

/** 推演芯片（4.4）的成功率倍数、次数增减、材料效率增减。 */
export const DECRYPTORS: Readonly<Record<string, { chance: number; runs: number; me: number }>> = {
  decryptor_stable: { chance: 1.2, runs: -1, me: 0 },
  decryptor_lean: { chance: 0.9, runs: 0, me: 2 },
  decryptor_mass: { chance: 0.8, runs: 3, me: -1 },
};

type InventionPack = Pick<ConfigPack, 'ships' | 'modules'>;
type Levels = Record<string, number>;
const gradeOf = (pack: InventionPack, product: string) => pack.modules[product]?.grade ?? pack.ships[product]?.grade ?? 'std';
const researchSpeed = (levels: Levels): number => 1 - 0.05 * (levels.research ?? 0);
const SHIP_CLASS_FACTOR: Partial<Record<ShipClassKey, number>> = { frigate: 1, destroyer: 2, cruiser: 3, battlecruiser: 5, battleship: 8 };

/** 基础一条科研线，研究学每级加一条，上限六条。 */
export function researchLines(pack: Pick<ConfigPack, 'skills'>, levels: Levels): number {
  return Math.max(1, Math.min(6, 1 + Math.floor(skillEffectValue(pack.skills, levels, 'research.lines'))));
}

export function researchTimeS(recipe: Pick<RecipeDef, 'timeS'>, which: 'me' | 'te', currentLevel: number, levels: Levels): number {
  const factor = RESEARCH_COEFFICIENTS[which][Math.max(0, Math.min(RESEARCH_MAX_LEVEL - 1, currentLevel))];
  const materialSpeed = which === 'me' ? 1 + 0.05 * (levels.material_research ?? 0) : 1;
  return Math.max(60, Math.round(recipe.timeS * factor * researchSpeed(levels) / materialSpeed));
}

export function copyTimeS(recipe: Pick<RecipeDef, 'timeS'>, runs: number, levels: Levels): number {
  return Math.max(60, Math.round(recipe.timeS * 0.3 * runs * (1 - 0.05 * (levels.copying ?? 0))));
}

export const inventionTimeS = (recipe: Pick<RecipeDef, 'timeS'>): number => Math.max(3600, Math.round(recipe.timeS * 1.5));

/** 标准型出改进型、改进型出先进型，产物需要有配方和蓝图。 */
export function inventionTargetOf(pack: Pick<ConfigPack, 'items' | 'ships' | 'modules' | 'recipes'>, product: string): string | null {
  const t=pack.items[product]?.tech;
  if(t) return t.tier===5?null:designKey(t.series,t.tier+1);
  const grade = gradeOf(pack, product);
  const next = grade === 'std' ? 'imp' : grade === 'imp' ? 'adv' : null;
  if (!next) return null;
  const target = [...Object.values(pack.modules), ...Object.values(pack.ships)]
    .find((type) => type.upgradeOf === product && type.grade === next && pack.recipes[type.key]);
  if (!target || !blueprintKeyOf(pack, target.key)) return null;
  return target.key;
}

/** 旧有专精舰仍可从原型发明，通用晋级与专精分支分别选择。 */
export function inventionTargets(pack:Pick<ConfigPack,'items'|'ships'|'modules'|'recipes'>,product:string):string[] {
  const main=inventionTargetOf(pack,product);
  const branches=pack.ships[product]?.tech?.tier===1?Object.values(pack.ships)
    .filter(s=>s.tech?.tier===1&&s.upgradeOf===product&&s.rankRequired==null&&!s.route&&pack.recipes[s.key]).map(s=>s.key):[];
  return main?[main,...branches]:branches;
}

export function blueprintKeyOf(pack: Pick<ConfigPack, 'items'>, product: string): string | null {
  return blueprintType(pack,product) ?? Object.values(pack.items).find((item) => item.category === 'blueprint' && item.blueprintOf === product)?.key ?? null;
}

export function archiveOf(pack:InventionPack,product:string) {
  const m=pack.modules[product];
  if(pack.ships[product])return 'hull';
  if(m?.damage || m?.slotType==='weapon')return 'weapon';
  if(m?.slotType==='passive'||m?.slotType==='rig')return 'defense';
  if(m?.family==='afterburner'||m?.family==='jumpDrive')return 'propulsion';
  if(m?.slotType==='bay'||m?.family==='commandLink')return 'command';
  return 'electronics';
}

export function inventionMaterials(pack: InventionPack, product: string, decryptor: string | null): Record<string, number> {
  const ship = pack.ships[product];
  const factor = ship ? (SHIP_CLASS_FACTOR[ship.class] ?? 10) : 0;
  const materials: Record<string, number> = ship
    ? { research_data: factor * 20, precision_instrument: Math.min(10, Math.max(2, factor)) }
    : { research_data: 10, precision_instrument: 1 };
  const tier=(ship??pack.modules[product])?.tech?.tier??1;
  if(tier>=3) {
    materials.research_data *= 3;
    materials.resonant_array = Math.max(1,factor);
    materials.datum_core = Math.max(1,Math.ceil(factor/2));
  }
  if(tier===4)materials['archive_'+archiveOf(pack,product)]=1;
  if (decryptor) materials[decryptor] = 1;
  return materials;
}

/** 以发明目标判定基础成功率，星球科研加成是百分点。 */
export function inventionChance(pack: InventionPack, target: string, levels: Levels, decryptor: string | null, planetBonus = 0): number {
  const chip = decryptor && Object.hasOwn(DECRYPTORS, decryptor) ? DECRYPTORS[decryptor] : undefined;
  const base = ((pack.ships[target]??pack.modules[target])?.tech?.tier??0)>=3 || gradeOf(pack, target) === 'adv' ? 0.18 : pack.ships[target] ? 0.25 : 0.35;
  const engineering = Math.max(levels.hull_engineering ?? 0, levels.weapon_engineering ?? 0, levels.propulsion_engineering ?? 0, levels.electronics_engineering ?? 0);
  const skillFactor = 1 + 0.02 * (levels.invention ?? 0) + 0.02 * engineering;
  return Math.min(1, base * skillFactor * (chip?.chance ?? 1) + planetBonus);
}

export function inventionOutput(pack: InventionPack, target: string, decryptor: string | null): { runs: number; me: number; te: number } {
  const chip = decryptor && Object.hasOwn(DECRYPTORS, decryptor) ? DECRYPTORS[decryptor] : undefined;
  const ship = pack.ships[target];
  let runs = ship ? (ship.class === 'frigate' || ship.class === 'destroyer' ? 3 : 1) : 10;
  if (((pack.ships[target]??pack.modules[target])?.tech?.tier??0)>=3 || gradeOf(pack, target) === 'adv') runs = Math.max(1, Math.floor(runs / 2));
  return { runs: Math.max(1, runs + (chip?.runs ?? 0)), me: Math.max(0, 2 + (chip?.me ?? 0)), te: 4 };
}
