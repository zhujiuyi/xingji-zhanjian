import type { ConfigPack } from '../config/types';
import { DECRYPTORS } from './science';
import { skillEffectValue } from './skills';

export type RelicActivity = 'relicIdentify' | 'relicReverse';
export const isRelicActivity = (value: unknown): value is RelicActivity => value === 'relicIdentify' || value === 'relicReverse';

export interface RelicGrade {
  identifyFee: number;
  timeS: number;
  data: number;
  chance: number;
  runs: { min: number; max: number };
  identified: Record<string, string>;
}

export interface RelicCategory {
  skill: string;
  effect: string;
  products: string[];
}

export interface RelicConfig {
  identifyTimeS: number;
  chanceCap: number;
  grades: Record<string, RelicGrade>;
  categories: Record<string, RelicCategory>;
}

export function identifiedRelic(config: RelicConfig, key: string): { grade: RelicGrade; category: RelicCategory } | null {
  for (const grade of Object.values(config.grades)) {
    for (const [category, itemKey] of Object.entries(grade.identified)) {
      if (itemKey === key) return { grade, category: config.categories[category] };
    }
  }
  return null;
}

export function identifyTimeS(pack: Pick<ConfigPack, 'skills'>, config: RelicConfig, levels: Record<string, number>): number {
  return Math.ceil(config.identifyTimeS * (1 + skillEffectValue(pack.skills, levels, 'relic.identifyTime') / 100));
}

export function relicChance(pack: Pick<ConfigPack, 'skills'>, config: RelicConfig, grade: RelicGrade, category: RelicCategory,
  levels: Record<string, number>, chip?: string | null): number {
  const bonus = skillEffectValue(pack.skills, levels, 'relic.reverseChance') + skillEffectValue(pack.skills, levels, 'relic.reverseChance', category.effect);
  return Math.min(config.chanceCap, (grade.chance + bonus / 100) * (chip ? DECRYPTORS[chip].chance : 1));
}
