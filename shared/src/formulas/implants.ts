import type { ConfigPack, Modifier, ModuleType } from '../config/types';

export interface ImplantEffect {
  stat: string;
  value: number;
  when?: string;
}

/** 同一套装必须装有核心，部件按槽计数。普通部件与已激活的核心效果都来自配置。 */
export function implantEffects(items: ConfigPack['items'], keys: readonly string[]): ImplantEffect[] {
  const slots = new Map<number, NonNullable<ConfigPack['items'][string]['implant']>>();
  for (const key of keys) {
    const implant = items[key]?.implant;
    if (implant) slots.set(implant.slot, implant);
  }
  const installed = [...slots.values()];
  const effects = installed.flatMap((i) => i.effects);
  const core = slots.get(6);
  if (core?.set && core.setBonus && installed.filter((i) => i.set === core.set).length >= core.setBonus.pieces)
    effects.push(...core.setBonus.effects);
  return effects;
}

export function implantTotal(effects: readonly ImplantEffect[], stat: string): number {
  return effects.reduce((n, e) => n + (e.stat === stat && !e.when ? e.value : 0), 0);
}

export function implantShipModifiers(effects: readonly ImplantEffect[]): Modifier[] {
  return effects.map((e) => ({
    attr:
      e.stat === 'armorResist'
        ? 'armorResistAll'
        : e.stat === 'command.linkBonus'
          ? 'commandLinkEffect'
          : e.when
            ? `${e.stat}:${e.when}`
            : e.stat,
    value: e.value,
    op: 'pct',
  }));
}

export function implantedModule(module: ModuleType, mods: readonly Modifier[]): ModuleType {
  if (!mods.length) return module;
  let result = module;
  if (module.damage) {
    const group =
      module.family === 'missile'
        ? 'missile'
        : module.family === 'drone' || module.family === 'fighter'
          ? 'drone'
          : module.damage.cor > module.damage.kin && module.damage.cor >= module.damage.therm
            ? 'corrosive'
            : module.damage.therm > module.damage.kin
              ? 'energy'
              : 'kinetic';
    const factor = (attr: string) => 1 + mods.reduce((n, m) => n + (m.attr === `implant.${attr}:${group}` ? m.value : 0), 0) / 100;
    const damage = factor('weaponDamage'),
      tracking = factor('weaponTracking'),
      rate = factor('weaponRateOfFire');
    if (damage !== 1 || tracking !== 1 || rate !== 1)
      result = {
        ...module,
        damage: {
          kin: module.damage.kin * damage,
          therm: module.damage.therm * damage,
          exp: module.damage.exp * damage,
          cor: module.damage.cor * damage,
        },
        cycleTime: module.cycleTime && module.cycleTime / rate,
        tracking: module.tracking && module.tracking * tracking,
        ...(module.missile ? { missile: { ...module.missile, explosionVelocity: module.missile.explosionVelocity * tracking } } : {}),
      };
  }
  if (module.params?.armorRepair) {
    const pct = mods.reduce((n, m) => n + (m.attr === 'armorRepair' ? m.value : 0), 0);
    if (pct) result = { ...result, params: { ...module.params, armorRepair: module.params.armorRepair * (1 + pct / 100) } };
  }
  return result;
}
