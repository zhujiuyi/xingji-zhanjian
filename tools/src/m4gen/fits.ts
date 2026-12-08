/**
 * 标准装配（每艘玩家可开的舰船、无人舰各一份 `fit_<舰船 key>_std`）。按舰级尺寸和路线选武器、坦克方式，
 * 生成后自动校验槽位、尺寸、CPU、能源、改装容量、舱位；超出时从被动、主动槽末尾去掉模块并打印出来人工核对。
 */
import type { ModDef, Route } from './common';
import type { ShipClass, ShipDef } from './ships';

export interface FitDef {
  key: string;
  name: string;
  shipType: string;
  modules: string[];
  rigs: string[];
  bays: Record<string, number>;
  note?: string;
}

const MOD_SIZE: Record<ShipClass, 'S' | 'M' | 'L' | 'XL'> = {
  frigate: 'S',
  destroyer: 'S',
  cruiser: 'M',
  battlecruiser: 'M',
  battleship: 'L',
  carrier: 'XL',
  dreadnought: 'XL',
  supercarrier: 'XL',
  titan: 'XL',
  industrial: 'M',
  mining: 'M',
  transport: 'M',
  freighter: 'L',
  miningCapital: 'XL',
  capsule: 'S',
};
const RIG_SIZE: Record<ShipClass, 's' | 'm' | 'l'> = {
  frigate: 's',
  destroyer: 's',
  cruiser: 'm',
  battlecruiser: 'm',
  battleship: 'l',
  carrier: 'l',
  dreadnought: 'l',
  supercarrier: 'l',
  titan: 'l',
  industrial: 'm',
  mining: 'm',
  transport: 'm',
  freighter: 'l',
  miningCapital: 'l',
  capsule: 's',
};
const k = (base: string, size: string): string => `${base}_${size.toLowerCase()}`;
const rep = (key: string, n: number): string[] => Array(Math.max(0, n)).fill(key);

interface Plan {
  weapons: string[];
  active: string[];
  passive: string[];
  rigs: string[];
  bays?: Record<string, number>;
  note?: string;
}

/** 通用舰的手工方案（M0～M2 已有装配的不再生成）。 */
function genericPlan(s: ShipDef): Plan | null {
  const sz = MOD_SIZE[s.class];
  const rs = RIG_SIZE[s.class];
  const [w] = s.slots;
  const armorRig = `rig_armor_armor_layering_${rs}`;
  const shieldRig = `rig_shield_shield_capacity_${rs}`;
  switch (s.key) {
    case 'gousuo':
      return { weapons: rep('rapid_gun_s', w), active: ['microwarp_s', 'warp_scrambler', 'warp_disruptor', 'webifier'], passive: ['armor_plate_s', 'inertial_stabilizer'], rigs: [`rig_mobility_thruster_nozzle_s`, `rig_mobility_light_frame_s`] };
    case 'mizhen':
      return { weapons: rep('missile_light', w), active: ['ecm_s', 'ecm_s', 'ecm_s', 'afterburner_s'], passive: ['shield_extender_s', 'shield_extender_s', 'inertial_stabilizer'], rigs: ['rig_electronic_scan_amplifier_s', 'rig_electronic_lock_extender_s'] };
    case 'anzhu':
      return { weapons: rep('rapid_gun_s', w), active: ['cloak', 'onboard_scanner', 'ship_scanner', 'afterburner_s'], passive: ['shield_extender_s', 'inertial_stabilizer'], rigs: ['rig_electronic_signal_compressor_s', 'rig_electronic_scan_amplifier_s'] };
    case 'luopan':
      return { weapons: ['probe_launcher', 'rapid_gun_s'], active: ['onboard_scanner', 'hacking_module', 'relic_analyzer', 'afterburner_s'], passive: ['shield_extender_s', 'inertial_stabilizer', 'hull_reinforcer_s'], rigs: ['rig_electronic_scan_amplifier_s', 'rig_electronic_scan_amplifier_s'] };
    case 'luowang':
      return { weapons: ['interdiction_field', ...rep('rapid_gun_s', w - 1)], active: ['microwarp_s', 'warp_disruptor', 'webifier'], passive: ['armor_plate_s', 'shield_extender_s'], rigs: ['rig_mobility_thruster_nozzle_s', armorRig] };
    case 'haojiao':
      return { weapons: rep('rapid_gun_s', w), active: ['command_link_offense', 'command_link_armor', 'afterburner_s'], passive: ['armor_plate_s', 'armor_plate_s', 'shield_extender_s'], rigs: [armorRig, armorRig] };
    case 'huichun':
      return { weapons: ['remote_armor_m', 'remote_armor_m', 'remote_shield_m', 'remote_shield_m'], active: ['afterburner_m', 'armor_repairer_m', 'cap_booster_m', 'adaptive_hardener'], passive: ['armor_plate_m', 'armor_plate_m', 'shield_extender_m', 'hull_reinforcer_m'], rigs: ['rig_engineering_energy_circuit_m', 'rig_engineering_energy_circuit_m', armorRig] };
    case 'biri':
      return { weapons: rep('missile_standard', w), active: ['ecm_m', 'ecm_m', 'ecm_m', 'sensor_dampener', 'afterburner_m'], passive: ['shield_extender_m', 'shield_extender_m', 'inertial_stabilizer'], rigs: ['rig_electronic_scan_amplifier_m', 'rig_electronic_lock_extender_m', shieldRig] };
    case 'suolian':
      return { weapons: ['interdiction_field', ...rep('rapid_gun_m', w - 1)], active: ['microwarp_m', 'warp_scrambler', 'warp_disruptor', 'webifier', 'armor_repairer_m'], passive: ['armor_plate_m', 'armor_plate_m', 'hull_reinforcer_m'], rigs: [armorRig, armorRig, 'rig_mobility_thruster_nozzle_m'] };
    case 'wuying':
      return { weapons: ['probe_launcher', ...rep('rapid_gun_m', w - 1)], active: ['cloak', 'onboard_scanner', 'hacking_module', 'relic_analyzer', 'afterburner_m'], passive: ['shield_extender_m', 'inertial_stabilizer', 'hull_reinforcer_m'], rigs: ['rig_electronic_scan_amplifier_m', 'rig_electronic_signal_compressor_m', shieldRig] };
    case 'chongche':
      return { weapons: rep('rapid_gun_m', w), active: ['afterburner_m', 'armor_repairer_m', 'adaptive_hardener', 'damage_control'], passive: ['armor_plate_m', 'armor_plate_m', 'kinetic_loader', 'kinetic_loader'], rigs: [armorRig, armorRig, armorRig] };
    case 'junu':
      return { weapons: rep('rapid_gun_l', w), active: ['afterburner_m', 'shield_booster_m', 'adaptive_hardener', 'tracking_computer'], passive: ['shield_extender_m', 'shield_extender_m', 'armor_plate_m', 'kinetic_loader'], rigs: [shieldRig, shieldRig, shieldRig], bays: { drone_light: 5 } };
    case 'shuaiqi':
      return { weapons: rep('rapid_gun_m', w), active: ['command_link_offense', 'command_link_shield', 'command_link_armor', 'afterburner_m', 'shield_booster_m'], passive: ['shield_extender_m', 'shield_extender_m', 'armor_plate_m', 'armor_plate_m'], rigs: [shieldRig, shieldRig, armorRig], bays: { drone_light: 5 } };
    case 'dizhu':
      return { weapons: rep('rapid_gun_l', w), active: ['afterburner_l', 'armor_repairer_l', 'adaptive_hardener', 'damage_control', 'tracking_computer'], passive: ['armor_plate_l', 'armor_plate_l', 'kinetic_loader', 'kinetic_loader', 'hull_reinforcer_l', 'inertial_stabilizer'], rigs: [armorRig, armorRig, armorRig], bays: { drone_medium: 5 } };
    case 'louchuan':
      return { weapons: ['remote_shield_xl', 'remote_shield_xl', 'remote_armor_xl', 'remote_armor_xl'], active: ['jump_drive_xl', 'shield_booster_xl', 'damage_control', 'adaptive_hardener', 'command_link_shield', 'sensor_booster'], passive: ['shield_extender_xl', 'shield_extender_xl', 'shield_extender_xl', 'resist_coating_therm', 'resist_coating_kin', 'hull_reinforcer_xl'], rigs: [shieldRig, shieldRig, shieldRig], bays: { fighter: 30 } };
    case 'pili':
      return { weapons: rep('siege_cannon', w), active: ['jump_drive_xl', 'armor_repairer_xl', 'damage_control', 'adaptive_hardener', 'tracking_computer'], passive: ['armor_plate_xl', 'armor_plate_xl', 'hull_reinforcer_xl', 'kinetic_loader', 'kinetic_loader', 'resist_coating_kin', 'resist_coating_therm'], rigs: [armorRig, armorRig, armorRig] };
    case 'jukun':
      return { weapons: ['remote_shield_xl', 'remote_shield_xl', 'remote_armor_xl', 'remote_armor_xl', 'missile_capital'], active: ['jump_drive_xxl', 'shield_booster_xl', 'armor_repairer_xl', 'damage_control', 'adaptive_hardener', 'command_link_offense', 'sensor_booster'], passive: ['shield_extender_xl', 'shield_extender_xl', 'armor_plate_xl', 'armor_plate_xl', 'hull_reinforcer_xl', 'resist_coating_therm', 'resist_coating_kin'], rigs: [shieldRig, armorRig, armorRig], bays: { fighter: 60 } };
    case 'kaitian':
      return { weapons: ['superweapon', 'missile_capital', 'missile_capital', 'missile_capital', 'remote_armor_xl', 'remote_armor_xl'], active: ['jump_drive_xxl', 'shield_booster_xl', 'armor_repairer_xl', 'damage_control', 'adaptive_hardener', 'command_link_armor'], passive: ['armor_plate_xl', 'armor_plate_xl', 'armor_plate_xl', 'shield_extender_xl', 'hull_reinforcer_xl', 'resist_coating_kin', 'resist_coating_therm', 'resist_coating_exp'], rigs: [armorRig, armorRig, armorRig] };
    // —— 民用舰 ——
    case 'mining_ant':
      return { weapons: ['miner_std', 'miner_std'], active: [], passive: ['hull_reinforcer_s'], rigs: [] };
    case 'shiwu':
      return { weapons: rep('gas_harvester', w), active: [], passive: ['hull_reinforcer_s'], rigs: ['rig_engineering_cargo_expansion_s'] };
    case 'shihuang':
      return { weapons: ['tractor_beam', 'salvager', 'salvager', 'salvager'], active: ['afterburner_s'], passive: ['hull_reinforcer_s'], rigs: ['rig_engineering_cargo_expansion_s', 'rig_engineering_cargo_expansion_s'] };
    case 'pack_beast':
      return { weapons: ['miner_std'], active: ['afterburner_m', 'shield_booster_m'], passive: ['shield_extender_m', 'inertial_stabilizer'], rigs: rep('rig_engineering_cargo_expansion_m', 3) };
    case 'deep_plow':
      return { weapons: rep('miner_std', w), active: ['shield_booster_m'], passive: ['mining_upgrade', 'hull_reinforcer_m'], rigs: [] };
    case 'yanxi':
      return { weapons: rep('miner_std', w), active: ['shield_booster_m', 'adaptive_hardener'], passive: ['mining_upgrade', 'mining_upgrade'], rigs: [shieldRig] };
    case 'zaobing':
      return { weapons: ['ice_harvester'], active: ['shield_booster_m'], passive: ['hull_reinforcer_m'], rigs: [] };
    case 'bingxi':
      return { weapons: ['ice_harvester', 'ice_harvester'], active: ['shield_booster_m', 'adaptive_hardener'], passive: ['hull_reinforcer_m', 'shield_extender_m'], rigs: [shieldRig] };
    case 'yedu':
      return { weapons: [], active: ['cloak', 'microwarp_m', 'adaptive_hardener'], passive: ['inertial_stabilizer', 'inertial_stabilizer', 'hull_reinforcer_m', 'hull_reinforcer_m'], rigs: ['rig_mobility_inertia_buffer_m', 'rig_mobility_inertia_buffer_m', 'rig_engineering_cargo_expansion_m'] };
    case 'tieduo':
      return { weapons: [], active: ['afterburner_m', 'adaptive_hardener', 'shield_booster_m'], passive: ['shield_extender_m', 'shield_extender_m', 'warp_stabilizer', 'warp_stabilizer', 'hull_reinforcer_m'], rigs: rep('rig_engineering_cargo_expansion_m', 3) };
    case 'jubo':
    case 'yuandu':
      return { weapons: [], active: [], passive: ['hull_reinforcer_l', 'hull_reinforcer_l', 'inertial_stabilizer', 'inertial_stabilizer'], rigs: rep('rig_engineering_cargo_expansion_l', 3) };
    case 'kuangcheng':
      return { weapons: [], active: ['jump_drive_xl', 'shield_booster_xl', 'damage_control', 'adaptive_hardener', 'command_link_mobility'], passive: ['shield_extender_xl', 'shield_extender_xl', 'mining_upgrade', 'mining_upgrade', 'hull_reinforcer_xl', 'resist_coating_exp'], rigs: [shieldRig, shieldRig, shieldRig] };
    case 'escape_pod':
      return { weapons: [], active: [], passive: [], rigs: [] };
    default:
      void sz;
      return null;
  }
}

/** 路线武器（按尺寸）与坦克方式。 */
const ROUTE_KIT: Record<Route, { weapon: Record<'S' | 'M' | 'L', string>; tank: 'armor' | 'shield'; actives: Record<'S' | 'M' | 'L', string[]>; amp: string }> = {
  tiebi: { weapon: { S: 'long_gun_s', M: 'mega_gun_m', L: 'mega_gun_l' }, tank: 'armor', actives: { S: [], M: ['anchor_brace_m'], L: ['anchor_brace_l'] }, amp: 'kinetic_loader' },
  yinglei: { weapon: { S: 'rapid_gun_s', M: 'rapid_gun_m', L: 'rapid_gun_l' }, tank: 'armor', actives: { S: [], M: [], L: [] }, amp: 'kinetic_loader' },
  huidun: { weapon: { S: 'pulse_laser_s', M: 'lance_beam_m', L: 'lance_beam_l' }, tank: 'shield', actives: { S: ['shield_overcharger_s'], M: ['shield_overcharger_m'], L: ['shield_overcharger_l'] }, amp: 'energy_focuser' },
  xiangwei: { weapon: { S: 'pulse_laser_s', M: 'pulse_laser_m', L: 'pulse_laser_l' }, tank: 'armor', actives: { S: ['phase_blink_s', 'phase_evade_s'], M: ['phase_blink_m', 'phase_evade_m'], L: ['phase_blink_l', 'phase_evade_l'] }, amp: 'energy_focuser' },
  huoti: { weapon: { S: 'spore_sprayer_s', M: 'spore_sprayer_m', L: 'spine_launcher_l' }, tank: 'armor', actives: { S: [], M: ['devourer_m'], L: ['devourer_l'] }, amp: 'hull_reinforcer' },
  chongqun: { weapon: { S: 'missile_light', M: 'missile_standard', L: 'missile_cruise' }, tank: 'armor', actives: { S: [], M: ['resonance_gland_m'], L: ['resonance_gland_l'] }, amp: 'hull_reinforcer' },
  qianwang: { weapon: { S: 'missile_light', M: 'missile_standard', L: 'missile_cruise' }, tank: 'shield', actives: { S: ['coherent_cloak_s', 'ecm_s'], M: ['coherent_cloak_m', 'ecm_m', 'sensor_dampener'], L: ['coherent_cloak_l', 'ecm_l', 'sensor_dampener'] }, amp: 'missile_guidance' },
  zhixie: { weapon: { S: 'missile_light', M: 'missile_standard', L: 'long_cruise_l' }, tank: 'shield', actives: { S: [], M: [], L: [] }, amp: 'missile_guidance' },
};

/** 路线首个武器槽的专用模块（入侵链路、远程维修）。 */
const FIRST_WEAPON: Partial<Record<Route, Record<'S' | 'M' | 'L', string>>> = {
  qianwang: { S: 'intrusion_link_s', M: 'intrusion_link_m', L: 'intrusion_link_l' },
};

function routePlan(s: ShipDef): Plan {
  const route = s.route!;
  const kit = ROUTE_KIT[route];
  const cls = s.class;
  const [w, a, p] = s.slots;
  const rs = RIG_SIZE[cls];
  const tankRig = kit.tank === 'armor' ? `rig_armor_armor_layering_${rs}` : `rig_shield_shield_capacity_${rs}`;
  const rigs = rep(tankRig, s.rig);
  const capital = ['carrier', 'dreadnought', 'supercarrier', 'titan'].includes(cls);
  if (capital) {
    const sup = cls === 'supercarrier' || cls === 'titan';
    const jd = sup ? 'jump_drive_xxl' : 'jump_drive_xl';
    const tankA = kit.tank === 'armor' ? 'armor_repairer_xl' : 'shield_booster_xl';
    const tankP = kit.tank === 'armor' ? 'armor_plate_xl' : 'shield_extender_xl';
    let weapons: string[];
    const bays: Record<string, number> = {};
    if (cls === 'dreadnought') weapons = rep('siege_cannon', w);
    else if (cls === 'titan') weapons = ['superweapon', ...rep(route === 'zhixie' ? 'long_cruise_xl' : 'missile_capital', Math.min(3, w - 1)), ...rep('remote_armor_xl', Math.max(0, w - 4))];
    else {
      weapons = [...rep(kit.tank === 'armor' ? 'remote_armor_xl' : 'remote_shield_xl', Math.min(2, w)), ...rep(route === 'zhixie' ? 'long_cruise_xl' : 'missile_capital', Math.max(0, w - 2))];
      const hangar = s.attributes.hangarSlots ?? 0;
      if (hangar > 0) bays.fighter = hangar * 5;
    }
    if (route === 'zhixie' && s.attributes.uavBay) {
      bays.na_u1 = Math.ceil(s.attributes.uavBay / 2);
      bays.na_u2 = Math.floor(s.attributes.uavBay / 2);
    }
    if (route === 'yinglei') {
      if (sup) Object.assign(bays, { deploy_forward_dock: 1, deploy_heavy_turret: 8, deploy_repair_platform: 6, deploy_point_defense: 6, deploy_phase_anchor: 4 });
      else Object.assign(bays, { deploy_forward_dock: 1, deploy_heavy_turret: 4, deploy_repair_platform: 4, deploy_point_defense: 4 });
    }
    const active = [jd, tankA, 'damage_control', 'adaptive_hardener', ...(route === 'huidun' ? ['shield_overcharger_xl'] : []), 'command_link_offense', 'sensor_booster', 'tracking_computer'].slice(0, a);
    const passive = [tankP, tankP, tankP, 'hull_reinforcer_xl', 'resist_coating_kin', 'resist_coating_therm', 'resist_coating_exp', 'resist_coating_cor'].slice(0, p);
    return { weapons, active, passive, rigs, bays };
  }
  const sz = MOD_SIZE[cls] as 'S' | 'M' | 'L';
  const wsz: 'S' | 'M' | 'L' = sz;
  let weapons = rep(kit.weapon[wsz], w);
  const first = FIRST_WEAPON[route]?.[wsz];
  if (first && w > 0) weapons = [first, ...rep(kit.weapon[wsz], w - 1)];
  // 营垒小船斥垒：远程装甲修复；后勤变体：远程维修
  if (s.key === 'chilei') weapons = ['remote_armor_s', 'remote_armor_s'];
  if (s.roles?.includes('logistics')) weapons = [...rep(s.key === 'ciguang' ? 'remote_shield_l' : 'remote_armor_l', 4), ...rep(kit.weapon[wsz], Math.max(0, w - 4))];
  if (s.key === 'ns_07x') weapons = ['intrusion_link_l', ...rep('missile_torpedo', w - 1)];
  const prop = k('afterburner', sz);
  const tankA = kit.tank === 'armor' ? k('armor_repairer', sz) : k('shield_booster', sz);
  const tankP = kit.tank === 'armor' ? k('armor_plate', sz) : k('shield_extender', sz);
  const routeActs = s.key === 'ns_07x' ? ['coherent_cloak_l', 'ecm_l'] : kit.actives[sz];
  // 相位路线：瞬移、规避放最前
  const active = (route === 'xiangwei' ? [...routeActs, prop, tankA] : [prop, tankA, ...routeActs]).concat(['adaptive_hardener', 'damage_control', 'tracking_computer', 'sensor_booster']).slice(0, a);
  const amp = kit.amp === 'hull_reinforcer' ? k('hull_reinforcer', sz) : kit.amp;
  const passive = [tankP, amp, tankP, k('hull_reinforcer', sz), amp, 'inertial_stabilizer', tankP].slice(0, p);
  const bays: Record<string, number> = {};
  if (route === 'zhixie' && s.attributes.uavBay) {
    bays.na_u1 = Math.ceil(s.attributes.uavBay / 2);
    bays.na_u2 = Math.floor(s.attributes.uavBay / 2);
  }
  if (route === 'yinglei' && s.attributes.deployBay) {
    const bay = s.attributes.deployBay;
    if (bay >= 15_000) Object.assign(bays, { deploy_heavy_turret: 3, deploy_repair_platform: 2, deploy_point_defense: 2, deploy_phase_anchor: 1 });
    else if (bay >= 8000) Object.assign(bays, { deploy_heavy_turret: 2, deploy_light_turret: 2, deploy_point_defense: 1 });
    else if (bay >= 5000) Object.assign(bays, { deploy_heavy_turret: 1, deploy_light_turret: 2, deploy_point_defense: 1 });
    else Object.assign(bays, { deploy_light_turret: 2, deploy_point_defense: 1 });
    if (s.key === 'guben') {
      for (const key of Object.keys(bays)) delete bays[key];
      Object.assign(bays, { deploy_repair_platform: 3, deploy_point_defense: 2 });
    }
  }
  return { weapons, active, passive, rigs, bays };
}

function uavPlan(s: ShipDef): Plan {
  if (s.key === 'na_u1') return { weapons: rep('missile_light', 3), active: ['afterburner_s', 'damage_control'], passive: ['shield_extender_s', 'shield_extender_s'], rigs: [] };
  return { weapons: rep('missile_light', 3), active: ['microwarp_s', 'warp_scrambler', 'webifier'], passive: ['shield_extender_s', 'inertial_stabilizer'], rigs: [] };
}

/** 生成标准装配；超出 CPU / 能源时从被动、主动槽末尾去掉模块（打印出来）。 */
export function buildFits(ships: ShipDef[], mods: Record<string, ModDef>, existingFits: Set<string>, log: (s: string) => void): FitDef[] {
  const out: FitDef[] = [];
  for (const s of ships) {
    if (existingFits.has(s.key)) continue;
    const plan = s.npcOnly ? uavPlan(s) : s.generic ? genericPlan(s) : routePlan(s);
    if (!plan) throw new Error(`没有 ${s.key} 的装配方案`);
    const weapons = plan.weapons.slice(0, s.slots[0]);
    let active = plan.active.slice(0, s.slots[1]);
    let passive = plan.passive.slice(0, s.slots[2]);
    const sum = (f: 'cpu' | 'power'): number => [...weapons, ...active, ...passive].reduce((n, key) => {
      const m = mods[key];
      if (!m) throw new Error(`${s.key} 的装配引用了不存在的模块 ${key}`);
      return n + m[f];
    }, 0);
    const cpuMax = s.attributes.cpu;
    const powMax = s.attributes.power;
    while ((sum('cpu') > cpuMax || sum('power') > powMax) && (passive.length || active.length)) {
      if (passive.length > 1 || !active.length) log(`  ${s.key}：去掉被动 ${passive.pop()}（CPU ${sum('cpu')}/${cpuMax}，能源 ${sum('power')}/${powMax}）`);
      else log(`  ${s.key}：去掉主动 ${active.pop()}（CPU ${sum('cpu')}/${cpuMax}，能源 ${sum('power')}/${powMax}）`);
      active = [...active];
      passive = [...passive];
    }
    if (sum('cpu') > cpuMax || sum('power') > powMax) log(`  !! ${s.key}：只剩武器仍超出 CPU ${sum('cpu')}/${cpuMax} 能源 ${sum('power')}/${powMax}`);
    out.push({ key: `fit_${s.key}_std`, name: `${s.name}·标准`, shipType: s.key, modules: [...weapons, ...active, ...passive], rigs: plan.rigs.slice(0, s.rig), bays: plan.bays ?? {}, note: plan.note });
  }
  return out;
}
