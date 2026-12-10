import type { Modifier, ModuleType, ShipType } from '../config/types';

/** 《舰船装配与战斗设计》5.12。链路的舰体、技能和植入体效果合计最高加成 50%。 */
export function commandEffect(ship: ShipType, level: number, extra: readonly Modifier[]): number {
  let bonus = 0;
  for (const mod of ship.bonuses) if (mod.attr === 'commandLinkEffect') bonus += mod.value * (mod.perLevel ? level : 1);
  for (const mod of extra) if (mod.attr === 'commandLinkEffect') bonus += mod.value;
  return Math.min(1.5, 1 + bonus / 100);
}

export function strongestLinks(sources: Iterable<{ module: Pick<ModuleType, 'params'>; multiplier: number }>): Modifier[] {
  const values = new Map<string, number>();
  for (const { module, multiplier } of sources) {
    for (const [parameter, value] of Object.entries(module.params ?? {})) {
      const attr = parameter === 'shieldResist' || parameter === 'armorResist' ? parameter + 'All' : parameter;
      const effective = value * multiplier;
      if (Math.abs(effective) > Math.abs(values.get(attr) ?? 0)) values.set(attr, effective);
    }
  }
  return [...values].sort(([a], [b]) => a.localeCompare(b)).map(([attr, value]) => ({ attr, value, op: 'pct' }));
}
