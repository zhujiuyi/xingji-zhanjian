import type { Modifier, ModuleSize, ModuleType, ShipAttributes, ShipClassKey, ShipType } from '../config/types';

/** 舰级允许的模块尺寸（《舰船装配与战斗设计》2.7：必须与舰体允许的尺寸匹配）。 */
export const CLASS_MODULE_SIZE: Record<ShipClassKey, ModuleSize> = { frigate: 'S', destroyer: 'S', cruiser: 'M' };

/** 舰船最终属性 + 武器修正倍率（按尺寸）。 */
export interface FittedShip {
  attrs: ShipAttributes;
  weaponDamageMult: Record<ModuleSize, number>;
  weaponTrackingMult: Record<ModuleSize, number>;
}

/** M0 角色技能统一按 3 级计算（技能体系在 M4 接入）。 */
export const M0_SKILL_LEVEL = 3;

/**
 * 计算装配后的舰船属性（《舰船装配与战斗设计》5.11 的简化版：同类先加值、后百分比，暂不做叠加惩罚）。
 * activeModules：当前处于激活状态的主动模块（例如推进加力器），其修正器只在激活期间生效。
 */
export function computeShipAttributes(
  ship: ShipType,
  modules: ModuleType[],
  skillLevel: number,
  activeModules: ModuleType[] = [],
): FittedShip {
  const attrs: ShipAttributes = { ...ship.attributes };
  const dmg: Record<ModuleSize, number> = { S: 1, M: 1 };
  const trk: Record<ModuleSize, number> = { S: 1, M: 1 };

  const mods: Modifier[] = [];
  for (const b of ship.bonuses) mods.push(b.perLevel ? { ...b, value: b.value * skillLevel } : b);
  for (const m of modules) if (m.slotType === 'passive' && m.modifiers) mods.push(...m.modifiers);
  for (const m of activeModules) if (m.modifiers) mods.push(...m.modifiers);

  const keyed = attrs as unknown as Record<string, number>;
  // 先加值
  for (const m of mods) {
    if (m.op === 'add' && m.attr in keyed) keyed[m.attr] += m.value;
  }
  // 再百分比
  for (const m of mods) {
    if (m.op !== 'pct') continue;
    const k = 1 + m.value / 100;
    if (m.attr === 'hpAll') {
      attrs.shieldHp *= k;
      attrs.armorHp *= k;
      attrs.structureHp *= k;
    } else if (m.attr.startsWith('weaponDamage:')) {
      dmg[m.attr.slice(13) as ModuleSize] *= k;
    } else if (m.attr.startsWith('weaponTracking:')) {
      trk[m.attr.slice(15) as ModuleSize] *= k;
    } else if (m.attr in keyed) {
      keyed[m.attr] *= k;
    }
  }
  return { attrs, weaponDamageMult: dmg, weaponTrackingMult: trk };
}
