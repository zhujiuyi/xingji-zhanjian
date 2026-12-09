/**
 * M4 任务 4c 装备清单（《舰船与装备清单》3.2～3.5；数值按《舰船装配与战斗设计》3.2、3.5、3.7、5.4～5.10、5.12，暂定）。
 * 每个函数返回一组 ModDef；existing = true 的是 M0～M2 已有的标准型，只用来派生改进型、先进型。
 */
import {
  corr,
  expl,
  graded,
  kinMix,
  MODULE_PRICE,
  r1,
  r4,
  RANK_BY_SIZE,
  RIG_PRICE,
  ROUTE_EQUIP_MULT,
  ROUTES,
  SIZE_ICON,
  SIZE_KEY,
  SIZE_NAME,
  therm,
  type Dmg,
  type ModDef,
  type Req,
  type Route,
  type Size,
} from './common';

const WEAPON_SKILL: Record<string, string> = { S: 'small_weapons', M: 'medium_weapons', L: 'large_weapons', XL: 'capital_weapons' };

/** 标准型 + 改进型 + 先进型（旗舰尺寸没有先进型，超级只有标准型）。skills(grade) 给出各档技能需求。 */
function tiers(std: ModDef, skills: (g: 'std' | 'imp' | 'adv') => Req[] | undefined, priceOverride?: number[]): ModDef[] {
  const prices = priceOverride ?? MODULE_PRICE[std.size];
  const s0 = skills('std');
  const out: ModDef[] = [{ ...std, price: prices[0], ...(s0 && !std.existing ? { requiredSkills: s0 } : {}) }];
  if (prices.length > 1) out.push(graded(std, 'imp', { price: prices[1], skills: skills('imp') }));
  if (prices.length > 2) out.push(graded(std, 'adv', { price: prices[2], skills: skills('adv'), upgradeOf: `${std.key}_imp` }));
  return out;
}
/** 常见的三档技能：标准 lv1（或不要求）、改进 lv3、先进 lv5。 */
const ladder =
  (skill: string, stdLevel: number | null = 1) =>
  (g: 'std' | 'imp' | 'adv'): Req[] | undefined =>
    g === 'std' ? (stdLevel ? [{ skill, level: stdLevel }] : undefined) : [{ skill, level: g === 'imp' ? 3 : 5 }];

// ———————————————— 武器 ————————————————

/** 炮塔基准（5.4 小型标准型）。尺寸换算：中 ×4.5 伤害、×1.33 周期、×2 射程、×0.33 追踪、信号 125、能耗 ×5；大 ×15、×2、×4、×0.1、400、×25。 */
const TURRETS = {
  rapid_gun: { name: '速射炮', dmg: 40, dt: 'kin', cycle: 3, opt: 1500, fall: 6000, trk: 0.4, energy: 0, spec: 'kinetic_weapons', fit: [0, 1] },
  long_gun: { name: '长管炮', dmg: 70, dt: 'kin', cycle: 6, opt: 12000, fall: 6000, trk: 0.12, energy: 0, spec: 'kinetic_weapons', fit: [2, 1.15] },
  pulse_laser: { name: '脉冲光炮', dmg: 36, dt: 'therm', cycle: 3, opt: 4000, fall: 2000, trk: 0.3, energy: 3, spec: 'energy_weapons', fit: [1, 1.05] },
  beam_laser: { name: '射线光炮', dmg: 64, dt: 'therm', cycle: 6, opt: 15000, fall: 4000, trk: 0.1, energy: 8, spec: 'energy_weapons', fit: [3, 1.25] },
} as const;
const TURRET_SCALE: Record<'S' | 'M' | 'L', { dmg: number; cyc: number; rng: number; trk: number; sig: number; en: number }> = {
  S: { dmg: 1, cyc: 1, rng: 1, trk: 1, sig: 40, en: 1 },
  M: { dmg: 4.5, cyc: 1.33, rng: 2, trk: 0.33, sig: 125, en: 5 },
  L: { dmg: 15, cyc: 2, rng: 4, trk: 0.1, sig: 400, en: 25 },
};
/** 炮塔 CPU / 能源（3.2：小 10/8、中 25/150、大 50/1,800；中型沿用 M0 的 110，大型取 1,300 让战列舰装得下满武器）。 */
const TURRET_FIT: Record<'S' | 'M' | 'L', [number, number]> = { S: [10, 8], M: [25, 110], L: [45, 1100] };

function dmgOf(dt: string, total: number): Dmg {
  return dt === 'kin' ? kinMix(total) : dt === 'therm' ? therm(total) : dt === 'cor' ? corr(total) : expl(total);
}

export function turretDef(base: keyof typeof TURRETS, size: 'S' | 'M' | 'L', over: Partial<ModDef> = {}): ModDef {
  const t = TURRETS[base];
  const s = TURRET_SCALE[size];
  const [cpu, pow] = TURRET_FIT[size];
  return {
    key: `${base}_${SIZE_KEY[size]}`,
    name: `${SIZE_NAME[size]}${t.name}`,
    family: 'turret',
    size,
    slotType: 'weapon',
    cpu: cpu + t.fit[0],
    power: Math.round(pow * t.fit[1]),
    cycleTime: Math.round(t.cycle * s.cyc),
    energyCost: t.energy * s.en,
    damage: dmgOf(t.dt, t.dmg * s.dmg),
    optimal: t.opt * s.rng,
    falloff: t.fall * s.rng,
    tracking: r4(t.trk * s.trk),
    weaponSig: s.sig,
    icon: `${t.name}_${SIZE_ICON[size]}`,
    price: 0,
    grade: 'std',
    ...over,
  };
}

export function weapons(): ModDef[] {
  const out: ModDef[] = [];
  for (const base of Object.keys(TURRETS) as (keyof typeof TURRETS)[]) {
    for (const size of ['S', 'M', 'L'] as const) {
      const existing = base === 'rapid_gun' && size !== 'L';
      const d = turretDef(base, size, existing ? { existing: true } : {});
      const spec = TURRETS[base].spec;
      const ws = WEAPON_SKILL[size];
      // 启程标准装配的小型速射炮暂不设技能需求（主会话待拍板）
      out.push(
        ...tiers(d, (g) =>
          g === 'std'
            ? base === 'rapid_gun' && size === 'S'
              ? undefined
              : [{ skill: ws, level: 1 }]
            : [
                { skill: ws, level: g === 'imp' ? 3 : 5 },
                { skill: spec, level: g === 'imp' ? 4 : 5 },
              ],
        ),
      );
    }
  }
  // 导弹（5.5）
  const MISSILES: { key: string; name: string; size: 'S' | 'M' | 'L'; dmg: number; cycle: number; speed: number; ft: number; er: number; ev: number; fit: [number, number]; icon: string; existing?: boolean }[] = [
    { key: 'missile_light', name: '轻型导弹发射器', size: 'S', dmg: 50, cycle: 5, speed: 3000, ft: 6, er: 40, ev: 200, fit: [20, 6], icon: '导弹发射器_轻型', existing: true },
    { key: 'missile_standard', name: '标准导弹发射器', size: 'M', dmg: 180, cycle: 6, speed: 3500, ft: 10, er: 130, ev: 120, fit: [40, 90], icon: '导弹发射器_标准', existing: true },
    { key: 'missile_cruise', name: '巡航导弹发射器', size: 'L', dmg: 450, cycle: 10, speed: 4000, ft: 25, er: 300, ev: 80, fit: [60, 1000], icon: '导弹发射器_巡航' },
    { key: 'missile_torpedo', name: '重型鱼雷发射器', size: 'L', dmg: 700, cycle: 10, speed: 1500, ft: 10, er: 450, ev: 60, fit: [60, 1150], icon: '导弹发射器_重型鱼雷' },
  ];
  for (const m of MISSILES) {
    const d: ModDef = {
      key: m.key,
      name: m.name,
      family: 'missile',
      size: m.size,
      slotType: 'weapon',
      cpu: m.fit[0],
      power: m.fit[1],
      cycleTime: m.cycle,
      energyCost: 0,
      damage: expl(m.dmg),
      missile: { speed: m.speed, flightTime: m.ft, explosionRadius: m.er, explosionVelocity: m.ev },
      icon: m.icon,
      price: 0,
      grade: 'std',
      existing: m.existing,
    };
    const ws = WEAPON_SKILL[m.size];
    out.push(
      ...tiers(d, (g) =>
        g === 'std'
          ? [{ skill: ws, level: 1 }]
          : [
              { skill: ws, level: g === 'imp' ? 3 : 5 },
              { skill: 'missile_weapons', level: g === 'imp' ? 4 : 5 },
            ],
      ),
    );
  }
  // 旗舰鱼雷发射器（航母、无畏舰可装；超级旗舰也可装）
  const capTorp: ModDef = {
    key: 'missile_capital',
    name: '旗舰鱼雷发射器',
    family: 'missile',
    size: 'XL',
    slotType: 'weapon',
    cpu: 100,
    power: 100_000,
    cycleTime: 20,
    energyCost: 0,
    damage: expl(12_000),
    missile: { speed: 2500, flightTime: 30, explosionRadius: 2000, explosionVelocity: 30 },
    requiresRole: ['capital'],
    icon: '旗舰鱼雷发射器',
    price: 0,
    grade: 'std',
  };
  out.push(...tiers(capTorp, (g) => [{ skill: 'capital_weapons', level: g === 'std' ? 1 : 3 }, ...(g === 'imp' ? [{ skill: 'missile_weapons', level: 4 }] : [])]));
  // 攻城主炮（无畏舰专用，只能在炮击姿态下开火，《舰船与装备清单》3.4）：小型长管炮 ×500 伤害、20 s、×6 射程、×0.02 追踪、信号 2,000
  const siege: ModDef = {
    key: 'siege_cannon',
    name: '攻城主炮',
    family: 'turret',
    size: 'XL',
    slotType: 'weapon',
    cpu: 100,
    power: 100_000,
    cycleTime: 20,
    energyCost: 0,
    damage: kinMix(35_000),
    optimal: 72_000,
    falloff: 36_000,
    tracking: 0.0024,
    weaponSig: 2000,
    requiresRole: ['siege'],
    mechanics: ['siege', 'hullDamageType'],
    params: { siegeOnly: 1 },
    icon: '攻城主炮',
    price: 0,
    grade: 'std',
    note: '伤害类型跟舰体（ShipType.weaponDamageType），通用型为动能；只能在炮击姿态下开火（4d）',
  };
  out.push(
    ...tiers(siege, (g) => [
      { skill: 'capital_weapons', level: g === 'std' ? 1 : 3 },
      { skill: 'siege_operations', level: g === 'std' ? 1 : 4 },
    ]),
  );
  // 超级主炮（超级无畏专用，5.4）：伤害不写进 damage（模拟里没有超级主炮，避免计入面板 DPS），写在 params
  out.push({
    key: 'superweapon',
    name: '超级主炮',
    family: 'superweapon',
    size: 'XXL',
    slotType: 'weapon',
    cpu: 200,
    power: 800_000,
    requiresRole: ['titan'],
    mechanics: ['superweapon', 'hullDamageType'],
    params: { alpha: 800_000, chargeS: 30, cooldownS: 900, minTargetClass: 6 },
    requiredSkills: [{ skill: 'superweapon_operations', level: 1 }],
    icon: '超级主炮',
    price: 150_000_000,
    grade: 'std',
    note: '只能打旗舰级及以上和建筑；充能 30 s、冷却 15 min、高安禁用；伤害类型跟舰体',
  });
  return out;
}

// ———————————————— 无人机、舰载机（舱位物品，5.6） ————————————————

export function drones(): ModDef[] {
  const out: ModDef[] = [];
  const DR = [
    { key: 'drone_light', name: '轻型无人机', icon: '轻型', size: 'S' as Size, vol: 5, bw: 5, speed: 1800, hp: 300, dmg: 24, cyc: 2, range: 1500, trk: 0.5, sig: 25, lvl: 1 },
    { key: 'drone_medium', name: '中型无人机', icon: '中型', size: 'M' as Size, vol: 10, bw: 10, speed: 1200, hp: 800, dmg: 66, cyc: 3, range: 2000, trk: 0.25, sig: 50, lvl: 2 },
    { key: 'drone_heavy', name: '重型无人机', icon: '重型', size: 'L' as Size, vol: 25, bw: 25, speed: 600, hp: 2500, dmg: 180, cyc: 4, range: 3000, trk: 0.08, sig: 120, lvl: 3 },
    { key: 'drone_sentry', name: '驻停型无人机', icon: '驻停', size: 'L' as Size, vol: 25, bw: 25, speed: 0, hp: 2000, dmg: 240, cyc: 6, range: 40000, trk: 0.03, sig: 300, lvl: 4 },
  ];
  for (const d of DR) {
    const def: ModDef = {
      key: d.key,
      name: d.name,
      family: 'drone',
      size: d.size,
      slotType: 'bay',
      bay: 'drone',
      cpu: 0,
      power: 0,
      cycleTime: d.cyc,
      damage: kinMix(d.dmg),
      optimal: d.range,
      falloff: 0,
      tracking: d.trk,
      weaponSig: d.sig,
      volume: d.vol,
      params: { bandwidth: d.bw, speed: d.speed, hp: d.hp },
      scale: ['hp'],
      mechanics: ['drones'],
      icon: `无人机_${d.icon}_玄穹`,
      price: 0,
      grade: 'std',
      note: '图标按势力有 4 套，默认用玄穹',
    };
    out.push(...tiers(def, (g) => (g === 'std' ? [{ skill: 'drones', level: d.lvl }] : [{ skill: 'drones', level: 5 }, { skill: 'drone_specialization', level: g === 'imp' ? 1 : 3 }])));
  }
  const SUPPORT: { key: string; name: string; icon: string; params: Record<string, number>; mech: string }[] = [
    { key: 'drone_logistics', name: '后勤无人机', icon: '后勤', params: { bandwidth: 10, speed: 1200, hp: 800, repair: 150, cycleS: 5, range: 5000 }, mech: 'remoteRepair' },
    { key: 'drone_ewar', name: '电子战无人机', icon: '电子战', params: { bandwidth: 10, speed: 1200, hp: 800, jamStrength: 2, cycleS: 20, range: 10000 }, mech: 'ewar' },
  ];
  for (const d of SUPPORT) {
    const def: ModDef = {
      key: d.key,
      name: d.name,
      family: 'drone',
      size: 'M',
      slotType: 'bay',
      bay: 'drone',
      cpu: 0,
      power: 0,
      volume: 10,
      params: d.params,
      scale: ['hp', 'repair', 'jamStrength'],
      mechanics: ['drones', d.mech],
      icon: `无人机_${d.icon}_玄穹`,
      price: 0,
      grade: 'std',
    };
    out.push(...tiers(def, (g) => (g === 'std' ? [{ skill: 'drones', level: 3 }] : [{ skill: 'drones', level: 5 }, { skill: 'drone_specialization', level: g === 'imp' ? 1 : 3 }])));
  }
  // 舰载机（每中队 3～6 架；物品 = 1 架）
  const fighter: ModDef = {
    key: 'fighter',
    name: '舰载机',
    family: 'fighter',
    size: 'XL',
    slotType: 'bay',
    bay: 'hangar',
    cpu: 0,
    power: 0,
    cycleTime: 3,
    damage: kinMix(750),
    optimal: 5000,
    falloff: 0,
    tracking: 0.1,
    weaponSig: 300,
    volume: 500,
    params: { speed: 3000, hp: 6000, squadronMin: 3, squadronMax: 6 },
    scale: ['hp'],
    mechanics: ['fighters'],
    icon: '舰载机_玄穹',
    price: 0,
    grade: 'std',
    note: '图标按势力有 4 套，默认用玄穹；价格按 1 架',
  };
  out.push(...tiers(fighter, (g) => [{ skill: 'fighters', level: g === 'std' ? 1 : 4 }], [1_000_000, 10_000_000]));
  return out;
}

// ———————————————— 防御 ————————————————

export function defense(): ModDef[] {
  const out: ModDef[] = [];
  const sizes4: Size[] = ['S', 'M', 'L', 'XL'];
  // 护盾扩展器 / 装甲板 / 结构加固（被动，加血量；装甲板加质量、护盾扩展器加信号）
  const EXT: Record<Size, [number, number, number, number]> = { S: [15, 10, 300, 5], M: [30, 80, 1000, 10], L: [50, 450, 2600, 20], XL: [60, 40_000, 60_000, 200], XXL: [0, 0, 0, 0], U: [0, 0, 0, 0] };
  const PLATE: Record<Size, [number, number, number, number]> = { S: [10, 10, 300, 150], M: [20, 100, 1000, 1200], L: [35, 500, 2600, 10_000], XL: [50, 45_000, 65_000, 100_000], XXL: [0, 0, 0, 0], U: [0, 0, 0, 0] };
  const HULL: Record<Size, [number, number, number]> = { S: [8, 1, 200], M: [18, 5, 700], L: [30, 50, 1800], XL: [40, 2000, 45_000], XXL: [0, 0, 0], U: [0, 0, 0] };
  for (const s of sizes4) {
    const [c, p, hp, sig] = EXT[s];
    out.push(
      ...tiers(
        {
          key: `shield_extender_${SIZE_KEY[s]}`,
          name: `${SIZE_NAME[s]}护盾扩展器`,
          family: 'shieldExtender',
          size: s,
          slotType: 'passive',
          cpu: c,
          power: p,
          modifiers: [{ attr: 'shieldHp', op: 'add', value: hp }],
          side: [{ attr: 'signature', op: 'add', value: sig }],
          icon: `护盾扩展器_${SIZE_ICON[s]}`,
          price: 0,
          grade: 'std',
          existing: s === 'S' || s === 'M',
        },
        ladder('shield_engineering', null),
      ),
    );
    const [c2, p2, hp2, mass] = PLATE[s];
    out.push(
      ...tiers(
        {
          key: `armor_plate_${SIZE_KEY[s]}`,
          name: `${SIZE_NAME[s]}装甲板`,
          family: 'armorPlate',
          size: s,
          slotType: 'passive',
          cpu: c2,
          power: p2,
          modifiers: [{ attr: 'armorHp', op: 'add', value: hp2 }],
          side: [{ attr: 'mass', op: 'add', value: mass }],
          icon: `装甲板_${SIZE_ICON[s]}`,
          price: 0,
          grade: 'std',
          existing: s === 'S' || s === 'M',
        },
        ladder('armor_engineering', null),
      ),
    );
    const [c3, p3, hp3] = HULL[s];
    out.push(
      ...tiers(
        {
          key: `hull_reinforcer_${SIZE_KEY[s]}`,
          name: `${SIZE_NAME[s]}结构加固`,
          family: 'hullReinforcer',
          size: s,
          slotType: 'passive',
          cpu: c3,
          power: p3,
          modifiers: [{ attr: 'structureHp', op: 'add', value: hp3 }],
          icon: `结构加固_${SIZE_ICON[s]}`,
          price: 0,
          grade: 'std',
        },
        ladder('hull_reinforcement', null),
      ),
    );
  }
  // 抗性涂层（单类型 +25%）
  const RES = [
    ['kin', '动能'],
    ['therm', '热能'],
    ['exp', '爆破'],
    ['cor', '腐蚀'],
  ] as const;
  for (const [dt, zh] of RES) {
    out.push(
      ...tiers(
        {
          key: `resist_coating_${dt}`,
          name: `${zh}抗性涂层`,
          family: 'resistCoating',
          size: 'U',
          slotType: 'passive',
          cpu: 10,
          power: 1,
          params: { [`resist_${dt}`]: 25 },
          scale: [`resist_${dt}`],
          mechanics: ['resist'],
          icon: `抗性涂层_${zh}`,
          price: 0,
          grade: 'std',
          note: '三层同时加该类型抗性（%）',
        },
        ladder('hull_reinforcement', null),
      ),
    );
  }
  // 护盾回充器、装甲修复器（主动，自我维修）
  const BOOST: Record<string, [number, number, number, number, number]> = { S: [20, 8, 3, 40, 20], M: [35, 60, 4, 160, 80], L: [55, 500, 5, 480, 280], XL: [80, 30_000, 10, 12_000, 4000] };
  const REP: Record<string, [number, number, number, number, number]> = { S: [15, 8, 6, 80, 30], M: [30, 90, 10, 350, 120], L: [50, 600, 12, 1000, 400], XL: [75, 32_000, 15, 25_000, 5000] };
  for (const s of sizes4) {
    const [c, p, cyc, amt, en] = BOOST[s];
    out.push(
      ...tiers(
        {
          key: `shield_booster_${SIZE_KEY[s]}`,
          name: `${SIZE_NAME[s]}护盾回充器`,
          family: 'shieldBooster',
          size: s,
          slotType: 'active',
          cpu: c,
          power: p,
          cycleTime: cyc,
          energyCost: en,
          params: { shieldRepair: amt },
          scale: ['shieldRepair'],
          mechanics: ['selfRepair'],
          icon: `护盾回充器_${SIZE_ICON[s]}`,
          price: 0,
          grade: 'std',
        },
        ladder('shield_engineering', null),
      ),
    );
    const [c2, p2, cyc2, amt2, en2] = REP[s];
    out.push(
      ...tiers(
        {
          key: `armor_repairer_${SIZE_KEY[s]}`,
          name: `${SIZE_NAME[s]}装甲修复器`,
          family: 'armorRepairer',
          size: s,
          slotType: 'active',
          cpu: c2,
          power: p2,
          cycleTime: cyc2,
          energyCost: en2,
          params: { armorRepair: amt2 },
          scale: ['armorRepair'],
          mechanics: ['selfRepair'],
          icon: `装甲修复器_${SIZE_ICON[s]}`,
          price: 0,
          grade: 'std',
        },
        ladder('armor_engineering', null),
      ),
    );
  }
  out.push(
    ...tiers(
      {
        key: 'adaptive_hardener',
        name: '自适应抗性增幅器',
        family: 'adaptiveHardener',
        size: 'U',
        slotType: 'active',
        cpu: 30,
        power: 1,
        cycleTime: 10,
        energyCost: 10,
        params: { resistAll: 15 },
        scale: ['resistAll'],
        mechanics: ['resist'],
        icon: '自适应抗性增幅器',
        price: 0,
        grade: 'std',
      },
      ladder('damage_control', null),
    ),
    ...tiers(
      {
        key: 'damage_control',
        name: '损管单元',
        family: 'damageControl',
        size: 'U',
        slotType: 'active',
        cpu: 25,
        power: 1,
        cycleTime: 10,
        energyCost: 0,
        limitGroup: 'damageControl',
        params: { resistAllLayers: 10 },
        scale: ['resistAllLayers'],
        mechanics: ['resist'],
        icon: '损管单元',
        price: 0,
        grade: 'std',
      },
      ladder('damage_control', 1),
    ),
  );
  return out;
}

// ———————————————— 推进 ————————————————

export function propulsion(): ModDef[] {
  const out: ModDef[] = [];
  const AB: Record<string, [number, number, number]> = { S: [15, 10, 12], M: [25, 60, 45], L: [45, 1000, 150] };
  const MWD: Record<string, [number, number, number]> = { S: [20, 12, 30], M: [40, 150, 120], L: [60, 1200, 450] };
  for (const s of ['S', 'M', 'L'] as const) {
    const [c, p, e] = AB[s];
    out.push(
      ...tiers(
        {
          key: `afterburner_${SIZE_KEY[s]}`,
          name: `${SIZE_NAME[s]}推进加力器`,
          family: 'afterburner',
          size: s,
          slotType: 'active',
          cpu: c,
          power: p,
          cycleTime: 10,
          energyCost: e,
          limitGroup: 'propulsion',
          modifiers: [{ attr: 'maxSpeed', op: 'pct', value: 120 }],
          icon: `推进加力器_${SIZE_ICON[s]}`,
          price: 0,
          grade: 'std',
          existing: s !== 'L',
        },
        ladder('propulsion_operation', null),
      ),
    );
    const [c2, p2, e2] = MWD[s];
    out.push(
      ...tiers(
        {
          key: `microwarp_${SIZE_KEY[s]}`,
          name: `${SIZE_NAME[s]}高能冲刺器`,
          family: 'microwarpdrive',
          size: s,
          slotType: 'active',
          cpu: c2,
          power: p2,
          cycleTime: 10,
          energyCost: e2,
          limitGroup: 'propulsion',
          modifiers: [{ attr: 'maxSpeed', op: 'pct', value: 450 }],
          side: [
            { attr: 'signature', op: 'pct', value: 300 },
            { attr: 'energyMax', op: 'pct', value: -15 },
          ],
          mechanics: ['scramblerShutdown'],
          icon: `高能冲刺器_${SIZE_ICON[s]}`,
          price: 0,
          grade: 'std',
          note: '被短程跃迁抑制时失效（4d）',
        },
        ladder('propulsion_operation', 1),
      ),
    );
  }
  out.push(
    ...tiers(
      {
        key: 'inertial_stabilizer',
        name: '惯性稳定器',
        family: 'inertialStabilizer',
        size: 'U',
        slotType: 'passive',
        cpu: 15,
        power: 1,
        modifiers: [{ attr: 'agility', op: 'pct', value: -12 }],
        side: [{ attr: 'signature', op: 'pct', value: 8 }],
        icon: '惯性稳定器',
        price: 0,
        grade: 'std',
      },
      ladder('propulsion_operation', null),
    ),
  );
  return out;
}

// ———————————————— 电子战、电子支援（5.9） ————————————————

export function electronic(): ModDef[] {
  const out: ModDef[] = [];
  const ew = ladder('electronic_warfare', 1);
  const tackle = ladder('interdiction', 1);
  // 分尺寸：锁定干扰器、能量瓦解器、能量吸取器
  const SZ: Record<'S' | 'M' | 'L', { ecm: number[]; neut: number[]; vamp: number[]; cpu: number; pow: number }> = {
    S: { ecm: [20_000, 3, 10], neut: [5000, 40, 24], vamp: [5000, 15], cpu: 30, pow: 1 },
    M: { ecm: [30_000, 4, 30], neut: [12_000, 200, 120], vamp: [12_000, 60], cpu: 35, pow: 3 },
    L: { ecm: [40_000, 5, 80], neut: [25_000, 800, 480], vamp: [25_000, 250], cpu: 40, pow: 5 },
  };
  for (const s of ['S', 'M', 'L'] as const) {
    const z = SZ[s];
    out.push(
      ...tiers(
        {
          key: `ecm_${SIZE_KEY[s]}`,
          name: `${SIZE_NAME[s]}锁定干扰器`,
          family: 'ecm',
          size: s,
          slotType: 'active',
          cpu: z.cpu,
          power: z.pow,
          cycleTime: 20,
          energyCost: z.ecm[2],
          params: { optimal: z.ecm[0], falloff: z.ecm[0] / 2, jamStrength: z.ecm[1] },
          scale: ['jamStrength'],
          mechanics: ['ewar'],
          icon: `锁定干扰器_${SIZE_ICON[s]}`,
          price: 0,
          grade: 'std',
          note: '成功率 p = J / (J + 目标扫描强度)',
        },
        ew,
      ),
      ...tiers(
        {
          key: `energy_neutralizer_${SIZE_KEY[s]}`,
          name: `${SIZE_NAME[s]}能量瓦解器`,
          family: 'energyNeutralizer',
          size: s,
          slotType: 'active',
          cpu: z.cpu,
          power: z.pow,
          cycleTime: 12,
          energyCost: z.neut[2],
          params: { range: z.neut[0], drain: z.neut[1] },
          scale: ['drain'],
          mechanics: ['ewar'],
          icon: `能量瓦解器_${SIZE_ICON[s]}`,
          price: 0,
          grade: 'std',
        },
        ew,
      ),
      ...tiers(
        {
          key: `energy_vampire_${SIZE_KEY[s]}`,
          name: `${SIZE_NAME[s]}能量吸取器`,
          family: 'energyVampire',
          size: s,
          slotType: 'active',
          cpu: z.cpu,
          power: z.pow,
          cycleTime: 6,
          energyCost: 0,
          params: { range: z.vamp[0], transfer: z.vamp[1] },
          scale: ['transfer'],
          mechanics: ['ewar'],
          icon: `能量吸取器_${SIZE_ICON[s]}`,
          price: 0,
          grade: 'std',
        },
        ew,
      ),
    );
  }
  // 通用尺寸电子战
  const U: { key: string; name: string; family: string; cpu: number; pow: number; e: number; params: Record<string, number>; scale: string[]; skill: (g: 'std' | 'imp' | 'adv') => Req[] | undefined; slot?: 'weapon'; extra?: Partial<ModDef> }[] = [
    { key: 'sensor_dampener', name: '传感器抑制器', family: 'sensorDampener', cpu: 32, pow: 2, e: 8, params: { range: 30_000, lockRange: -30, lockTime: 30 }, scale: ['lockRange', 'lockTime'], skill: ew },
    { key: 'tracking_disruptor', name: '火控干扰器', family: 'trackingDisruptor', cpu: 32, pow: 2, e: 8, params: { range: 30_000, tracking: -30, weaponRange: -30 }, scale: ['tracking', 'weaponRange'], skill: ew },
    { key: 'target_painter', name: '目标标记器', family: 'targetPainter', cpu: 30, pow: 2, e: 8, params: { range: 40_000, signature: 30 }, scale: ['signature'], skill: ew },
    { key: 'webifier', name: '减速力场', family: 'webifier', cpu: 30, pow: 2, e: 10, params: { range: 10_000, maxSpeed: -50 }, scale: ['maxSpeed'], skill: ew },
    { key: 'warp_scrambler', name: '短程跃迁抑制器', family: 'warpScrambler', cpu: 30, pow: 1, e: 5, params: { range: 9000, strength: 2 }, scale: ['range'], skill: tackle },
    { key: 'warp_disruptor', name: '远程跃迁抑制器', family: 'warpDisruptor', cpu: 32, pow: 2, e: 8, params: { range: 24_000, strength: 1 }, scale: ['range'], skill: tackle },
    {
      key: 'interdiction_field',
      name: '抑制场发射器',
      family: 'interdictionField',
      cpu: 40,
      pow: 5,
      e: 50,
      params: { radius: 20_000, durationS: 120, cooldownS: 120 },
      scale: ['radius'],
      skill: tackle,
      slot: 'weapon',
      extra: { requiresRole: ['interdictor'], limitGroup: 'interdictionField', cycleTime: 120, note: '只有拦截驱逐、重型拦截能装；高安禁用' },
    },
  ];
  for (const u of U) {
    out.push(
      ...tiers(
        {
          key: u.key,
          name: u.name,
          family: u.family,
          size: 'U',
          slotType: u.slot ?? 'active',
          cpu: u.cpu,
          power: u.pow,
          cycleTime: 5,
          energyCost: u.e,
          params: u.params,
          scale: u.scale,
          mechanics: [u.family === 'warpScrambler' || u.family === 'warpDisruptor' || u.family === 'interdictionField' ? 'warpDisrupt' : 'ewar'],
          icon: u.name,
          price: 0,
          grade: 'std',
          ...(u.extra ?? {}),
        },
        u.skill,
      ),
    );
  }
  // 电子支援
  const sup = ladder('electronics', 1);
  out.push(
    ...tiers(
      {
        key: 'sensor_booster',
        name: '传感器增幅器',
        family: 'sensorBooster',
        size: 'U',
        slotType: 'active',
        cpu: 25,
        power: 1,
        cycleTime: 10,
        energyCost: 8,
        modifiers: [
          { attr: 'lockRange', op: 'pct', value: 25 },
          { attr: 'lockTimeBase', op: 'pct', value: -20 },
        ],
        icon: '传感器增幅器',
        price: 0,
        grade: 'std',
      },
      sup,
    ),
    ...tiers(
      {
        key: 'tracking_computer',
        name: '火控计算机',
        family: 'trackingComputer',
        size: 'U',
        slotType: 'active',
        cpu: 25,
        power: 2,
        cycleTime: 10,
        energyCost: 8,
        modifiers: (['S', 'M', 'L', 'XL'] as const).map((s) => ({ attr: `weaponTracking:${s}`, op: 'pct' as const, value: 15 })),
        params: { weaponRange: 15 },
        scale: ['weaponRange'],
        mechanics: ['weaponRange'],
        icon: '火控计算机',
        price: 0,
        grade: 'std',
      },
      sup,
    ),
    ...tiers(
      {
        key: 'eccm',
        name: '抗干扰模块',
        family: 'eccm',
        size: 'U',
        slotType: 'active',
        cpu: 25,
        power: 2,
        cycleTime: 10,
        energyCost: 8,
        modifiers: [{ attr: 'scanStrength', op: 'pct', value: 30 }],
        icon: '抗干扰模块',
        price: 0,
        grade: 'std',
      },
      sup,
    ),
    ...tiers(
      {
        key: 'warp_stabilizer',
        name: '跃迁稳定器',
        family: 'warpStabilizer',
        size: 'U',
        slotType: 'passive',
        cpu: 10,
        power: 1,
        modifiers: [{ attr: 'warpStability', op: 'add', value: 1 }],
        side: [{ attr: 'lockRange', op: 'pct', value: -30 }],
        mechanics: ['warpDisrupt'],
        icon: '跃迁稳定器',
        price: 0,
        grade: 'std',
        note: '改进型、先进型的稳定度仍为 +1（取整），副作用不变',
      },
      sup,
    ).map((m) => ({ ...m, modifiers: [{ attr: 'warpStability', op: 'add' as const, value: 1 }] })),
  );
  return out;
}

// ———————————————— 工程（5.10、5.12）、伤害增幅 ————————————————

export function engineering(): ModDef[] {
  const out: ModDef[] = [];
  const REMOTE = [
    { key: 'remote_shield', name: '远程护盾传输器', family: 'remoteShield', amt: 250, cyc: 5, opt: 20_000, fall: 10_000, e: 90, p: 'shieldRepair' },
    { key: 'remote_armor', name: '远程装甲修复器', family: 'remoteArmor', amt: 300, cyc: 6, opt: 15_000, fall: 8000, e: 80, p: 'armorRepair' },
    { key: 'remote_hull', name: '远程结构修复器', family: 'remoteHull', amt: 120, cyc: 6, opt: 8000, fall: 4000, e: 60, p: 'hullRepair' },
    { key: 'remote_energy', name: '远程能量传输器', family: 'remoteEnergy', amt: 200, cyc: 6, opt: 15_000, fall: 8000, e: 100, p: 'energyTransfer' },
  ];
  /** 尺寸换算：小 ×0.25、大 ×3、旗舰 ×20；射程小 ×0.5、大 ×2、旗舰 ×4（暂定） */
  const RS: Record<string, { k: number; rng: number; cpu: number; pow: number }> = {
    S: { k: 0.25, rng: 0.5, cpu: 15, pow: 10 },
    M: { k: 1, rng: 1, cpu: 30, pow: 110 },
    L: { k: 3, rng: 2, cpu: 50, pow: 1000 },
    XL: { k: 20, rng: 4, cpu: 60, pow: 38_000 },
  };
  for (const r of REMOTE) {
    for (const s of ['S', 'M', 'L', 'XL'] as const) {
      const z = RS[s];
      out.push(
        ...tiers(
          {
            key: `${r.key}_${SIZE_KEY[s]}`,
            name: `${SIZE_NAME[s]}${r.name}`,
            family: r.family,
            size: s,
            slotType: 'weapon',
            cpu: z.cpu,
            power: z.pow,
            cycleTime: r.cyc,
            energyCost: Math.round(r.e * z.k),
            params: { [r.p]: Math.round(r.amt * z.k), optimal: r.opt * z.rng, falloff: r.fall * z.rng },
            scale: [r.p],
            mechanics: ['remoteRepair'],
            icon: `${r.name}_${SIZE_ICON[s]}`,
            price: 0,
            grade: 'std',
          },
          (g) => [{ skill: 'remote_repair', level: g === 'std' ? 1 : g === 'imp' ? 3 : 5 }, ...(s === 'XL' ? [{ skill: 'capital_piloting', level: 1 }] : [])],
        ),
      );
    }
  }
  const CAP: Record<string, [number, number, number]> = { S: [10, 5, 100], M: [15, 60, 400], L: [25, 500, 1500] };
  for (const s of ['S', 'M', 'L'] as const) {
    const [c, p, amt] = CAP[s];
    out.push(
      ...tiers(
        {
          key: `cap_booster_${SIZE_KEY[s]}`,
          name: `${SIZE_NAME[s]}能量注入器`,
          family: 'capBooster',
          size: s,
          slotType: 'active',
          cpu: c,
          power: p,
          cycleTime: 10,
          energyCost: 0,
          params: { energy: amt },
          scale: ['energy'],
          mechanics: ['capBooster'],
          icon: `能量注入器_${SIZE_ICON[s]}`,
          price: 0,
          grade: 'std',
          note: '每次消耗一枚能量电池（energy_cell）',
        },
        ladder('energy_management', 1),
      ),
    );
  }
  const LINKS = [
    ['offense', '进攻协同', { weaponDamage: 8, weaponRange: 8 }],
    ['shield', '护盾协同', { shieldHp: 10, shieldResist: 5 }],
    ['armor', '装甲协同', { armorHp: 10, armorResist: 5 }],
    ['mobility', '机动协同', { maxSpeed: 8, alignTime: -10 }],
    ['sensor', '传感协同', { lockRange: 15, scanStrength: 15 }],
  ] as const;
  for (const [k, zh, p] of LINKS) {
    out.push(
      ...tiers(
        {
          key: `command_link_${k}`,
          name: `${zh}指挥链路`,
          family: 'commandLink',
          size: 'U',
          slotType: 'active',
          cpu: 40,
          power: 10,
          cycleTime: 10,
          energyCost: 20,
          params: { ...p },
          scale: Object.keys(p),
          requiresRole: ['command', 'capital'],
          mechanics: ['commandLink'],
          icon: `指挥链路_${zh}`,
          price: 0,
          grade: 'std',
          note: '作用于同一编队 / 同一支 NPC 舰队、同一交战区；只有指挥型舰船和旗舰级以上能装',
        },
        ladder('fleet_coordination', 1),
      ),
    );
  }
  out.push(
    ...tiers(
      {
        key: 'cloak',
        name: '隐身装置',
        family: 'cloak',
        size: 'U',
        slotType: 'active',
        cpu: 30,
        power: 1,
        cycleTime: 5,
        energyCost: 0,
        limitGroup: 'cloak',
        requiresRole: ['stealth'],
        params: { cloakStrength: 20, speedPenalty: -50, revealLockDelayS: 5, revealRange: 2000 },
        scale: ['cloakStrength'],
        mechanics: ['cloak'],
        icon: '隐身装置',
        price: 0,
        grade: 'std',
        note: '只限隐身侦察舰、隐身运输舰（4.2.7）',
      },
      ladder('cloaking', 1),
    ),
    ...tiers(
      {
        key: 'scan_pulse',
        name: '广域探测脉冲',
        family: 'scanPulse',
        size: 'U',
        slotType: 'active',
        cpu: 30,
        power: 5,
        cycleTime: 60,
        energyCost: 50,
        params: { radius: 20_000, revealS: 10 },
        scale: ['radius'],
        mechanics: ['cloak'],
        icon: '广域探测脉冲',
        price: 0,
        grade: 'std',
      },
      ladder('electronics', 1),
    ),
    ...tiers(
      {
        key: 'tractor_beam',
        name: '牵引光束',
        family: 'tractorBeam',
        size: 'U',
        slotType: 'weapon',
        cpu: 20,
        power: 1,
        cycleTime: 5,
        energyCost: 5,
        params: { range: 20_000, pullSpeed: 500 },
        scale: ['range'],
        mechanics: ['tractor'],
        icon: '牵引光束',
        price: 0,
        grade: 'std',
      },
      ladder('salvaging', 1),
    ),
    ...tiers(
      {
        key: 'salvager',
        name: '打捞器',
        family: 'salvager',
        size: 'U',
        slotType: 'weapon',
        cpu: 20,
        power: 1,
        cycleTime: 10,
        energyCost: 5,
        params: { range: 5000, chanceBonus: 0 },
        mechanics: ['salvage'],
        icon: '打捞器',
        price: 0,
        grade: 'std',
        note: '改进型、先进型成功率另加 5% / 10%（绝对值）',
      },
      ladder('salvaging', 1),
    ).map((m) => ({ ...m, params: { ...m.params!, chanceBonus: m.grade === 'imp' ? 5 : m.grade === 'adv' ? 10 : 0 } })),
    // 跳跃引擎（旗舰级以上；同类限装 1）
    ...tiers(
      {
        key: 'jump_drive_xl',
        name: '旗舰跳跃引擎',
        family: 'jumpDrive',
        size: 'XL',
        slotType: 'active',
        cpu: 50,
        power: 20_000,
        limitGroup: 'jumpDrive',
        requiresRole: ['capital'],
        params: { rangeLy: 5, fuelPerLy: 1000 },
        mechanics: ['jumpDrive'],
        icon: '跳跃引擎_旗舰',
        price: 0,
        grade: 'std',
        note: '距离、燃料、冷却见《宇宙结构与社交设计》4.5；改进型燃料 −10%',
      },
      (g) => [{ skill: 'jump_navigation', level: g === 'std' ? 1 : 4 }],
    ).map((m) => (m.grade === 'imp' ? { ...m, params: { rangeLy: 5, fuelPerLy: 900 } } : m)),
    {
      key: 'jump_drive_xxl',
      name: '超级跳跃引擎',
      family: 'jumpDrive',
      size: 'XXL',
      slotType: 'active',
      cpu: 80,
      power: 60_000,
      limitGroup: 'jumpDrive',
      requiresRole: ['supercapital'],
      params: { rangeLy: 4, fuelPerLy: 2000 },
      mechanics: ['jumpDrive'],
      requiredSkills: [{ skill: 'jump_navigation', level: 3 }],
      icon: '跳跃引擎_超级',
      price: 30_000_000,
      grade: 'std',
    },
    ...tiers(
      {
        key: 'jump_beacon',
        name: '跳跃信标',
        family: 'jumpBeacon',
        size: 'U',
        slotType: 'active',
        cpu: 30,
        power: 1,
        cycleTime: 600,
        energyCost: 100,
        params: { durationS: 600 },
        mechanics: ['jumpBeacon'],
        icon: '跳跃信标',
        price: 0,
        grade: 'std',
        note: '展开 10 分钟，期间不能移动、对全星系可见',
      },
      ladder('jump_navigation', 1),
    ),
  );
  // 伤害增幅（被动，+10%，受叠加惩罚）
  const AMPS = [
    ['kinetic_loader', '动能装填器', 'weaponDamageType:kin', 'kinetic_weapons'],
    ['energy_focuser', '能量聚焦器', 'weaponDamageType:therm', 'energy_weapons'],
    ['missile_guidance', '导弹制导计算机', 'missileDamage', 'missile_weapons'],
    ['drone_amplifier', '无人机增幅器', 'droneDamage', 'drone_specialization'],
  ] as const;
  for (const [k, zh, attr, skill] of AMPS) {
    out.push(
      ...tiers(
        {
          key: k,
          name: zh,
          family: 'damageAmp',
          size: 'U',
          slotType: 'passive',
          cpu: 20,
          power: 1,
          modifiers: [{ attr, op: 'pct', value: 10 }],
          mechanics: ['damageByType'],
          icon: zh,
          price: 0,
          grade: 'std',
        },
        (g) => (g === 'std' ? [{ skill: 'gunnery', level: 1 }] : [{ skill: 'gunnery', level: g === 'imp' ? 3 : 5 }, { skill, level: g === 'imp' ? 2 : 4 }]),
      ),
    );
  }
  return out;
}

// ———————————————— 采集、扫描 ————————————————

export function harvestAndScan(): ModDef[] {
  const out: ModDef[] = [];
  // 采矿器：标准型已有（12 m³/60 s），改进型 16 m³（《经济与产业设计》2.2），先进型 19 m³（暂定）
  const miner: ModDef = { key: 'miner_std', name: '采矿器', family: 'miner', size: 'U', slotType: 'weapon', cpu: 25, power: 2, cycleTime: 60, energyCost: 0, harvest: { m3: 12, range: 10_000 }, icon: '采矿器', price: 20_000, grade: 'std', existing: true };
  out.push(miner);
  out.push({ ...graded(miner, 'imp', { price: 200_000, skills: [{ skill: 'mining', level: 4 }] }), key: 'miner_imp', harvest: { m3: 16, range: 10_000 } });
  out.push({ ...graded(miner, 'adv', { price: 1_000_000, skills: [{ skill: 'mining', level: 5 }], upgradeOf: 'miner_imp' }), key: 'miner_adv', harvest: { m3: 19, range: 10_000 } });
  out.push(
    ...tiers(
      { key: 'deep_miner', name: '深层采矿器', family: 'miner', size: 'U', slotType: 'weapon', cpu: 30, power: 3, cycleTime: 90, energyCost: 0, harvest: { m3: 8, range: 10_000, kind: 'deep' }, mechanics: ['harvestKind'], icon: '深层采矿器', price: 0, grade: 'std', note: '只能采稀有、极稀有矿石' },
      (g) => [{ skill: 'deep_mining', level: g === 'std' ? 3 : g === 'imp' ? 4 : 5 }],
    ),
    ...tiers(
      { key: 'ice_harvester', name: '采冰器', family: 'miner', size: 'U', slotType: 'weapon', cpu: 30, power: 3, cycleTime: 300, energyCost: 0, harvest: { m3: 100, range: 10_000, kind: 'ice' }, mechanics: ['harvestKind'], icon: '采冰器', price: 0, grade: 'std', note: '每循环 1 块冰（100 m³）' },
      ladder('ice_harvesting', 1),
    ),
    ...tiers(
      { key: 'gas_harvester', name: '采气器', family: 'miner', size: 'U', slotType: 'weapon', cpu: 20, power: 2, cycleTime: 30, energyCost: 0, harvest: { m3: 10, range: 5000, kind: 'gas' }, mechanics: ['harvestKind'], icon: '采气器', price: 0, grade: 'std', note: '每 30 秒 2 单位（10 m³）；改进型 3 单位' },
      ladder('gas_harvesting', 1),
    ).map((m) => (m.grade === 'imp' ? { ...m, harvest: { ...m.harvest!, m3: 15 } } : m.grade === 'adv' ? { ...m, harvest: { ...m.harvest!, m3: 17.5 } } : m)),
    ...tiers(
      { key: 'mining_upgrade', name: '采矿强化器', family: 'miningUpgrade', size: 'U', slotType: 'passive', cpu: 20, power: 1, modifiers: [{ attr: 'harvestYield', op: 'pct', value: 5 }], mechanics: ['harvestYieldModule'], icon: '采矿强化器', price: 0, grade: 'std' },
      ladder('mining', 1),
    ),
  );
  // 扫描
  out.push(
    ...tiers(
      { key: 'probe_launcher', name: '探针发射器', family: 'probeLauncher', size: 'U', slotType: 'weapon', cpu: 20, power: 1, cycleTime: 5, energyCost: 5, params: { launcherMult: 1, maxProbes: 8 }, mechanics: ['probes'], icon: '探针发射器', price: 0, grade: 'std', note: '发射器系数 标准 1.0 / 改进 1.1 / 先进 1.2（《成长、探索与 PvE 设计》3.2）；消耗扫描探针 scan_probe' },
      ladder('astrometrics', 1),
    ).map((m) => ({ ...m, params: { launcherMult: m.grade === 'imp' ? 1.1 : m.grade === 'adv' ? 1.2 : 1, maxProbes: 8 } })),
    ...tiers(
      { key: 'onboard_scanner', name: '舰载扫描器', family: 'onboardScanner', size: 'U', slotType: 'active', cpu: 10, power: 1, cycleTime: 5, energyCost: 5, params: { cooldownS: 10, maxRangeAu: 16 }, mechanics: ['scan'], icon: '舰载扫描器', price: 0, grade: 'std' },
      (g) => (g === 'std' ? undefined : [{ skill: 'astrometrics', level: g === 'imp' ? 3 : 5 }]),
    ),
    ...tiers(
      { key: 'cargo_scanner', name: '货舱扫描器', family: 'cargoScanner', size: 'U', slotType: 'active', cpu: 20, power: 1, cycleTime: 5, energyCost: 10, params: { range: 15_000 }, scale: ['range'], mechanics: ['scan'], icon: '货舱扫描器', price: 0, grade: 'std' },
      ladder('electronics', 1),
    ),
    ...tiers(
      { key: 'ship_scanner', name: '舰船扫描器', family: 'shipScanner', size: 'U', slotType: 'active', cpu: 20, power: 1, cycleTime: 5, energyCost: 10, params: { range: 20_000 }, scale: ['range'], mechanics: ['scan'], icon: '舰船扫描器', price: 0, grade: 'std' },
      ladder('electronics', 1),
    ),
    ...tiers(
      { key: 'hacking_module', name: '破译模块', family: 'hackingModule', size: 'U', slotType: 'active', cpu: 20, power: 1, cycleTime: 5, energyCost: 10, params: { extraAttempts: 0, timeLimitS: 120 }, mechanics: ['hacking'], icon: '破译模块', price: 0, grade: 'std', note: '尝试次数 标准 +0 / 改进 +1 / 先进 +2（3.4）' },
      ladder('data_hacking', 1),
    ).map((m) => ({ ...m, params: { extraAttempts: m.grade === 'imp' ? 1 : m.grade === 'adv' ? 2 : 0, timeLimitS: 120 } })),
    ...tiers(
      { key: 'relic_analyzer', name: '遗迹勘测模块', family: 'relicAnalyzer', size: 'U', slotType: 'active', cpu: 20, power: 1, cycleTime: 5, energyCost: 10, params: { chargesPerActivation: 3, extraSteps: 0 }, mechanics: ['relic'], icon: '遗迹勘测模块', price: 0, grade: 'std', note: '每次激活 3 次充能修复损坏格（3.5）；改进型、先进型步数预算另 +1 / +2（暂定）' },
      ladder('relic_restoration', 1),
    ).map((m) => ({ ...m, params: { chargesPerActivation: 3, extraSteps: m.grade === 'imp' ? 1 : m.grade === 'adv' ? 2 : 0 } })),
  );
  return out;
}

// ———————————————— 改装件（3.3；六类 × 3 种 × 小中大） ————————————————

export const RIG_GROUPS = ['armor', 'shield', 'weapon', 'mobility', 'electronic', 'engineering'] as const;
export function rigs(): ModDef[] {
  const out: ModDef[] = [];
  type R = { key: string; group: (typeof RIG_GROUPS)[number]; name: string; mods: (s: 'S' | 'M' | 'L') => { main: ModDef['modifiers']; side: ModDef['side']; params?: Record<string, number>; mech?: string[] } };
  const LIST: R[] = [
    { key: 'armor_layering', group: 'armor', name: '装甲层叠件', mods: () => ({ main: [{ attr: 'armorHp', op: 'pct', value: 15 }], side: [{ attr: 'maxSpeed', op: 'pct', value: -10 }] }) },
    { key: 'impact_lining', group: 'armor', name: '抗冲击衬层', mods: () => ({ main: [], side: [{ attr: 'maxSpeed', op: 'pct', value: -10 }], params: { armorResist_kin: 12, armorResist_exp: 12 }, mech: ['resist'] }) },
    { key: 'thermal_lining', group: 'armor', name: '抗热衬层', mods: () => ({ main: [], side: [{ attr: 'maxSpeed', op: 'pct', value: -10 }], params: { armorResist_therm: 15 }, mech: ['resist'] }) },
    { key: 'shield_capacity', group: 'shield', name: '护盾扩容件', mods: () => ({ main: [{ attr: 'shieldHp', op: 'pct', value: 15 }], side: [{ attr: 'signature', op: 'pct', value: 10 }] }) },
    { key: 'shield_recharge', group: 'shield', name: '护盾回充调谐件', mods: () => ({ main: [{ attr: 'shieldRechargeTime', op: 'pct', value: -15 }], side: [{ attr: 'signature', op: 'pct', value: 10 }] }) },
    { key: 'shield_resist', group: 'shield', name: '抗性场调谐件', mods: () => ({ main: [], side: [{ attr: 'signature', op: 'pct', value: 10 }], params: { shieldResistAll: 12 }, mech: ['resist'] }) },
    { key: 'barrel_calibration', group: 'weapon', name: '炮管校准件', mods: (s) => ({ main: [{ attr: `weaponDamage:${s}`, op: 'pct', value: 10 }], side: [{ attr: 'cpu', op: 'pct', value: -10 }] }) },
    { key: 'range_extension', group: 'weapon', name: '射程延伸件', mods: () => ({ main: [], side: [{ attr: 'power', op: 'pct', value: -10 }], params: { weaponRange: 10 }, mech: ['weaponRange'] }) },
    { key: 'tracking_tuning', group: 'weapon', name: '追踪调谐件', mods: (s) => ({ main: [{ attr: `weaponTracking:${s}`, op: 'pct', value: 10 }], side: [{ attr: 'cpu', op: 'pct', value: -10 }] }) },
    { key: 'thruster_nozzle', group: 'mobility', name: '推进喷口改装件', mods: () => ({ main: [{ attr: 'maxSpeed', op: 'pct', value: 10 }], side: [{ attr: 'armorHp', op: 'pct', value: -10 }] }) },
    { key: 'light_frame', group: 'mobility', name: '轻量化骨架', mods: () => ({ main: [{ attr: 'agility', op: 'pct', value: -10 }], side: [{ attr: 'armorHp', op: 'pct', value: -10 }] }) },
    { key: 'inertia_buffer', group: 'mobility', name: '惯性缓冲件', mods: () => ({ main: [{ attr: 'alignTime', op: 'pct', value: -10 }], side: [{ attr: 'armorHp', op: 'pct', value: -10 }] }) },
    { key: 'lock_extender', group: 'electronic', name: '锁定增程件', mods: () => ({ main: [{ attr: 'lockRange', op: 'pct', value: 15 }], side: [{ attr: 'shieldHp', op: 'pct', value: -10 }] }) },
    { key: 'scan_amplifier', group: 'electronic', name: '扫描增幅件', mods: () => ({ main: [{ attr: 'scanStrength', op: 'pct', value: 15 }], side: [{ attr: 'shieldHp', op: 'pct', value: -10 }] }) },
    { key: 'signal_compressor', group: 'electronic', name: '信号压缩件', mods: () => ({ main: [{ attr: 'signature', op: 'pct', value: -10 }], side: [{ attr: 'shieldHp', op: 'pct', value: -10 }] }) },
    { key: 'energy_circuit', group: 'engineering', name: '能量回路改装件', mods: () => ({ main: [{ attr: 'energyRegen', op: 'pct', value: 15 }], side: [{ attr: 'armorHp', op: 'pct', value: -5 }] }) },
    { key: 'cpu_expansion', group: 'engineering', name: '处理器扩容件', mods: () => ({ main: [{ attr: 'cpu', op: 'pct', value: 10 }], side: [{ attr: 'armorHp', op: 'pct', value: -5 }] }) },
    { key: 'cargo_expansion', group: 'engineering', name: '货舱扩展件', mods: () => ({ main: [{ attr: 'cargo', op: 'pct', value: 17 }], side: [{ attr: 'armorHp', op: 'pct', value: -5 }] }) },
  ];
  const COST: Record<'S' | 'M' | 'L', number> = { S: 75, M: 100, L: 120 };
  for (const r of LIST) {
    for (const s of ['S', 'M', 'L'] as const) {
      const m = r.mods(s);
      out.push({
        key: `rig_${r.group}_${r.key}_${SIZE_KEY[s]}`,
        name: `${SIZE_NAME[s]}${r.name}`,
        family: 'rig',
        size: s,
        slotType: 'rig',
        cpu: 0,
        power: 0,
        ...(m.main && m.main.length ? { modifiers: m.main } : {}),
        side: m.side,
        ...(m.params ? { params: m.params } : {}),
        ...(m.mech ? { mechanics: m.mech } : {}),
        rigCost: COST[s],
        requiredSkills: [{ skill: 'rigging', level: 1 }],
        icon: r.name,
        price: RIG_PRICE[s]!,
        grade: 'std',
      });
    }
  }
  return out;
}

// ———————————————— 路线专属装备（3.3；只有标准型，价格 = 同尺寸标准型 × 1.5） ————————————————

function routeMod(route: Route, d: Omit<ModDef, 'price' | 'grade' | 'faction' | 'route' | 'rankRequired'> & { rank?: number; priceOverride?: number }): ModDef {
  const r = ROUTES[route];
  const { rank, priceOverride, ...rest } = d;
  const lvl = d.size === 'XL' || d.size === 'XXL' ? 5 : d.size === 'L' || d.size === 'M' ? 3 : 1;
  return {
    ...rest,
    price: priceOverride ?? Math.round(MODULE_PRICE[d.size][0] * ROUTE_EQUIP_MULT),
    grade: 'std',
    faction: r.faction,
    route,
    rankRequired: rank ?? RANK_BY_SIZE[d.size],
    requiredSkills: [...(d.requiredSkills ?? []), { skill: r.skill, level: lvl }],
  };
}

export function routeEquipment(): ModDef[] {
  const out: ModDef[] = [];
  // 铁壁：巨炮（长管炮变体：单发 ×1.6、周期 ×1.6、射程 +20%）、锚定支架
  for (const s of ['M', 'L'] as const) {
    const lg = turretDef('long_gun', s);
    out.push(
      routeMod('tiebi', {
        ...lg,
        key: `mega_gun_${SIZE_KEY[s]}`,
        name: `${SIZE_NAME[s]}巨炮`,
        cycleTime: Math.round(lg.cycleTime! * 1.6),
        damage: kinMix((lg.damage!.kin + lg.damage!.exp) * 1.6),
        optimal: Math.round(lg.optimal! * 1.2),
        falloff: Math.round(lg.falloff! * 1.2),
        cpu: lg.cpu + 5,
        power: Math.round(lg.power * 1.1),
        icon: `巨炮_${SIZE_ICON[s]}`,
        requiredSkills: [{ skill: WEAPON_SKILL[s], level: 1 }],
      }),
      routeMod('tiebi', {
        key: `anchor_brace_${SIZE_KEY[s]}`,
        name: `${SIZE_NAME[s]}锚定支架`,
        family: 'anchorBrace',
        size: s,
        slotType: 'active',
        cpu: s === 'M' ? 30 : 50,
        power: s === 'M' ? 50 : 400,
        cycleTime: 15,
        energyCost: 0,
        forbidRole: ['capital'],
        params: { deployS: 15, kinRange: 30, kinDamage: 20, armorResist: 10 },
        mechanics: ['anchor'],
        icon: `锚定支架_${SIZE_ICON[s]}`,
        note: '展开 15 s：速度 0、不能跃迁；动能射程 +30%、伤害 +20%、装甲抗性 +10%，免疫减速和牵引；旗舰级不能装',
      }),
    );
  }
  // 营垒：部署件（放部署舱，4.2.2）
  const DEP: { key: string; name: string; icon: string; vol: number; t: number; hp: number[]; p: Record<string, number>; rank: number; price: number }[] = [
    { key: 'deploy_light_turret', name: '轻型炮台部署件', icon: '轻型炮台', vol: 500, t: 30, hp: [2000, 4000, 4000], p: { dps: 80, optimal: 20_000, tracking: 0.1, weaponSig: 125 }, rank: 1, price: 300_000 },
    { key: 'deploy_heavy_turret', name: '重型炮台部署件', icon: '重型炮台', vol: 2000, t: 60, hp: [8000, 16_000, 16_000], p: { dps: 300, optimal: 60_000, tracking: 0.03, weaponSig: 400 }, rank: 3, price: 1_500_000 },
    { key: 'deploy_point_defense', name: '点防御塔部署件', icon: '点防御塔', vol: 800, t: 30, hp: [3000, 6000, 6000], p: { range: 15_000, missilesPerCycle: 4, aoeDamage: 60, maxSignature: 60, cycleS: 2 }, rank: 1, price: 500_000 },
    { key: 'deploy_repair_platform', name: '维修平台部署件', icon: '维修平台', vol: 1500, t: 60, hp: [5000, 10_000, 10_000], p: { range: 40_000, targets: 5, armorRepair: 300, cycleS: 6 }, rank: 3, price: 1_000_000 },
    { key: 'deploy_phase_anchor', name: '相位锚定塔部署件', icon: '相位锚定塔', vol: 1000, t: 45, hp: [4000, 8000, 8000], p: { range: 30_000 }, rank: 4, price: 800_000 },
    { key: 'deploy_forward_dock', name: '前线船坞部署件', icon: '前线船坞', vol: 20_000, t: 300, hp: [100_000, 200_000, 200_000], p: { regenPctPerMin: 2, range: 50_000 }, rank: 6, price: 30_000_000 },
  ];
  for (const d of DEP) {
    out.push(
      routeMod('yinglei', {
        key: d.key,
        name: d.name,
        family: 'deployable',
        size: 'U',
        slotType: 'bay',
        bay: 'deploy',
        cpu: 0,
        power: 0,
        volume: d.vol,
        params: { deployS: d.t, shield: d.hp[0], armor: d.hp[1], structure: d.hp[2], ...d.p },
        mechanics: ['deploy'],
        ...(d.key === 'deploy_forward_dock' ? { requiresRole: ['dock'] } : {}),
        icon: `营垒部署件_${d.icon}`,
        rank: d.rank,
        priceOverride: d.price,
        requiredSkills: [{ skill: 'deployment_engineering', level: 1 }],
        note: '展开时舰船速度 < 20 m/s、离落点 5 km 内；主人离开星系 2 h 后自毁',
      }),
    );
  }
  // 辉盾：高能光束（射线光炮变体：射程 +25%、能耗 +50%）、护盾超充器
  for (const s of ['M', 'L'] as const) {
    const b = turretDef('beam_laser', s);
    out.push(
      routeMod('huidun', {
        ...b,
        key: `lance_beam_${SIZE_KEY[s]}`,
        name: `${SIZE_NAME[s]}高能光束`,
        optimal: Math.round(b.optimal! * 1.25),
        falloff: Math.round(b.falloff! * 1.25),
        energyCost: Math.round(b.energyCost! * 1.5),
        cpu: b.cpu + 5,
        icon: `高能光束_${SIZE_ICON[s]}`,
        requiredSkills: [{ skill: WEAPON_SKILL[s], level: 1 }],
      }),
    );
  }
  for (const s of ['S', 'M', 'L', 'XL'] as const) {
    const fit: Record<string, [number, number]> = { S: [20, 10], M: [35, 80], L: [55, 500], XL: [80, 35_000] };
    out.push(
      routeMod('huidun', {
        key: `shield_overcharger_${SIZE_KEY[s]}`,
        name: `${SIZE_NAME[s]}护盾超充器`,
        family: 'shieldOvercharger',
        size: s,
        slotType: 'active',
        cpu: fit[s][0],
        power: fit[s][1],
        cycleTime: 30,
        energyCost: 0,
        params: { capPct: 25, shieldPct: 30, decayPctPerS: 3, cooldownS: 30 },
        mechanics: ['overcharge'],
        icon: `护盾超充器_${SIZE_ICON[s]}`,
        note: '消耗能量池 25%，获得护盾最大值 30% 的超充护盾（最先承伤，每秒衰减 3%）',
      }),
    );
  }
  // 相位：相位瞬移器（旗舰级以上不能装）、相位规避器
  for (const s of ['S', 'M', 'L'] as const) {
    const fit: Record<string, [number, number]> = { S: [25, 10], M: [40, 100], L: [55, 600] };
    out.push(
      routeMod('xiangwei', {
        key: `phase_blink_${SIZE_KEY[s]}`,
        name: `${SIZE_NAME[s]}相位瞬移器`,
        family: 'phaseBlink',
        size: s,
        slotType: 'active',
        cpu: fit[s][0],
        power: fit[s][1],
        cycleTime: 1,
        energyCost: 0,
        forbidRole: ['capital'],
        params: { rangeKm: s === 'S' ? 15 : s === 'M' ? 20 : 25, capPct: 20, cooldownS: s === 'S' ? 30 : s === 'M' ? 45 : 60, noFireS: 2 },
        mechanics: ['phaseShift'],
        icon: `相位瞬移器_${SIZE_ICON[s]}`,
        note: '瞬移距离 护卫 / 驱逐 15 km、巡洋 / 战巡 20 km、战列 25 km；受短程抑制或在相位锚定塔范围内不能用',
      }),
      routeMod('xiangwei', {
        key: `phase_evade_${SIZE_KEY[s]}`,
        name: `${SIZE_NAME[s]}相位规避器`,
        family: 'phaseEvade',
        size: s,
        slotType: 'active',
        cpu: fit[s][0] - 5,
        power: fit[s][1],
        cycleTime: 5,
        energyCost: 0,
        params: { durationS: 5, damageMult: 0.4, capPct: 15, cooldownS: 40 },
        mechanics: ['phaseShift'],
        icon: `相位规避器_${SIZE_ICON[s]}`,
      }),
    );
  }
  // 活体：孢酸喷射器（近程腐蚀）、棘刺发射器（远程腐蚀）、吞噬器
  for (const s of ['S', 'M', 'L'] as const) {
    const sc = TURRET_SCALE[s];
    const [cpu, pow] = TURRET_FIT[s];
    const cor = { 'DoT 60/40 + 蚀损': 0 };
    void cor;
    out.push(
      routeMod('huoti', {
        key: `spore_sprayer_${SIZE_KEY[s]}`,
        name: `${SIZE_NAME[s]}孢酸喷射器`,
        family: 'turret',
        size: s,
        slotType: 'weapon',
        cpu,
        power: pow,
        cycleTime: Math.round(3 * sc.cyc),
        energyCost: 0,
        damage: corr(44 * sc.dmg),
        optimal: 1000 * sc.rng,
        falloff: 3000 * sc.rng,
        tracking: r4(0.4 * sc.trk),
        weaponSig: sc.sig,
        params: { biomassPerShot: 1 },
        mechanics: ['corrosion'],
        icon: `孢酸喷射器_${SIZE_ICON[s]}`,
        requiredSkills: [{ skill: WEAPON_SKILL[s], level: 1 }],
        note: '腐蚀：命中 60% 立即结算，40% 在 8 s 内分 8 跳；护盾为 0 时叠蚀损（5.4）',
      }),
      routeMod('huoti', {
        key: `spine_launcher_${SIZE_KEY[s]}`,
        name: `${SIZE_NAME[s]}棘刺发射器`,
        family: 'turret',
        size: s,
        slotType: 'weapon',
        cpu: cpu + 2,
        power: Math.round(pow * 1.15),
        cycleTime: Math.round(6 * sc.cyc),
        energyCost: 0,
        damage: corr(72 * sc.dmg),
        optimal: 10_000 * sc.rng,
        falloff: 5000 * sc.rng,
        tracking: r4(0.12 * sc.trk),
        weaponSig: sc.sig,
        params: { biomassPerShot: 1 },
        mechanics: ['corrosion'],
        icon: `棘刺发射器_${SIZE_ICON[s]}`,
        requiredSkills: [{ skill: WEAPON_SKILL[s], level: 1 }],
      }),
    );
  }
  for (const s of ['M', 'L'] as const) {
    out.push(
      routeMod('huoti', {
        key: `devourer_${SIZE_KEY[s]}`,
        name: `${SIZE_NAME[s]}吞噬器`,
        family: 'devourer',
        size: s,
        slotType: 'active',
        cpu: s === 'M' ? 30 : 45,
        power: s === 'M' ? 60 : 400,
        cycleTime: 20,
        energyCost: s === 'M' ? 40 : 150,
        params: { range: 5000, armorPct: 15, biomassYield: 20 },
        mechanics: ['devour'],
        icon: `吞噬器_${SIZE_ICON[s]}`,
        note: '对 5 km 内残骸使用，20 s 吞噬一个：恢复装甲最大值 15%，获得生物质；残骸物品销毁',
      }),
      // 虫群：共鸣腺【补充】
      routeMod('chongqun', {
        key: `resonance_gland_${SIZE_KEY[s]}`,
        name: `${SIZE_NAME[s]}共鸣腺`,
        family: 'resonanceGland',
        size: s,
        slotType: 'active',
        cpu: s === 'M' ? 30 : 45,
        power: s === 'M' ? 50 : 300,
        cycleTime: 30,
        energyCost: s === 'M' ? 30 : 120,
        params: { subcraftDamage: 20, durationS: 30, cooldownS: 60 },
        mechanics: ['subcraft'],
        icon: `共鸣腺_${SIZE_ICON[s]}`,
      }),
    );
  }
  // 潜网：相干隐身装置、入侵链路（武器槽）
  for (const s of ['S', 'M', 'L'] as const) {
    out.push(
      routeMod('qianwang', {
        key: `coherent_cloak_${SIZE_KEY[s]}`,
        name: `${SIZE_NAME[s]}相干隐身装置`,
        family: 'coherentCloak',
        size: s,
        slotType: 'active',
        cpu: s === 'S' ? 30 : s === 'M' ? 40 : 55,
        power: s === 'S' ? 5 : s === 'M' ? 50 : 300,
        cycleTime: 5,
        energyCost: 0,
        limitGroup: 'cloak',
        params: { cloakStrength: 30, speedPenalty: 0, revealLockDelayS: 2, canWarp: 1 },
        mechanics: ['cloak'],
        requiredSkills: [{ skill: 'cloaking', level: 1 }],
        icon: `相干隐身装置_${SIZE_ICON[s]}`,
      }),
      routeMod('qianwang', {
        key: `intrusion_link_${SIZE_KEY[s]}`,
        name: `${SIZE_NAME[s]}入侵链路`,
        family: 'intrusionLink',
        size: s,
        slotType: 'weapon',
        cpu: s === 'S' ? 25 : s === 'M' ? 40 : 55,
        power: s === 'S' ? 5 : s === 'M' ? 60 : 400,
        cycleTime: 20,
        energyCost: s === 'S' ? 20 : s === 'M' ? 60 : 200,
        params: { range: 25_000, baseS: 20, minS: 8, maxS: 40, cooldownS: 30 },
        mechanics: ['intrusion'],
        requiredSkills: [{ skill: 'electronic_warfare', level: 1 }],
        icon: `入侵链路_${SIZE_ICON[s]}`,
        note: '入侵时长 = 20 s × 目标扫描强度 / 自身入侵强度，取 [8, 40] s；效果：瘫痪 / 链路切断 / 能量锁',
      }),
    );
  }
  // 智械：长程巡航导弹发射器（只限战列舰以上；射程 150 km、速度 3,000、伤害 ×0.8）
  out.push(
    routeMod('zhixie', {
      key: 'long_cruise_l',
      name: '大型长程巡航导弹发射器',
      family: 'missile',
      size: 'L',
      slotType: 'weapon',
      cpu: 65,
      power: 1100,
      cycleTime: 10,
      energyCost: 0,
      damage: expl(360),
      missile: { speed: 3000, flightTime: 50, explosionRadius: 300, explosionVelocity: 80 },
      icon: '长程巡航导弹发射器_大型',
      requiredSkills: [{ skill: 'large_weapons', level: 1 }],
    }),
    routeMod('zhixie', {
      key: 'long_cruise_xl',
      name: '旗舰长程巡航导弹发射器',
      family: 'missile',
      size: 'XL',
      slotType: 'weapon',
      cpu: 110,
      power: 100_000,
      cycleTime: 20,
      energyCost: 0,
      damage: expl(9600),
      missile: { speed: 3000, flightTime: 50, explosionRadius: 2000, explosionVelocity: 30 },
      requiresRole: ['capital'],
      icon: '长程巡航导弹发射器_旗舰',
      requiredSkills: [{ skill: 'capital_weapons', level: 1 }],
    }),
  );
  return out;
}

// ———————————————— 派系装备变体（3.5）与远古科技型（3.7） ————————————————

export function factionVariants(all: Record<string, ModDef>): ModDef[] {
  const V: { key: string; name: string; base: string; faction: ModDef['faction']; sect: string; tweak: (m: ModDef) => Partial<ModDef>; icon: string }[] = [
    { key: 'tieguan_long_gun_l', name: '铁冠型大型长管炮', base: 'long_gun_l', faction: 'xuanqiong', sect: '铁冠派', icon: '铁冠型大型长管炮', tweak: (m) => ({ damage: scaleDmg(m.damage!, 1.05) }) },
    { key: 'shoucheng_armor_plate_m', name: '守成型中型装甲板', base: 'armor_plate_m', faction: 'xuanqiong', sect: '守成派', icon: '守成型装甲板', tweak: (m) => ({ modifiers: m.modifiers!.map((x) => ({ ...x, value: r1(x.value * 1.05) })) }) },
    { key: 'suyuan_hacking_module', name: '溯源型破译模块', base: 'hacking_module', faction: 'xuanqiong', sect: '溯源派', icon: '溯源型破译模块', tweak: (m) => ({ params: { ...m.params!, timeLimitS: 126 } }) },
    { key: 'shenghui_beam_laser_m', name: '圣辉型中型射线光炮', base: 'beam_laser_m', faction: 'yaoguang', sect: '圣辉学派', icon: '圣辉型射线光炮', tweak: (m) => ({ optimal: Math.round(m.optimal! * 1.05), falloff: Math.round(m.falloff! * 1.05) }) },
    { key: 'gonghe_shield_extender_m', name: '共和型中型护盾扩展器', base: 'shield_extender_m', faction: 'yaoguang', sect: '共和派', icon: '共和型护盾扩展器', tweak: (m) => ({ modifiers: m.modifiers!.map((x) => ({ ...x, value: r1(x.value * 1.05) })) }) },
    { key: 'shijia_tracking_computer', name: '世家型火控计算机', base: 'tracking_computer', faction: 'yaoguang', sect: '世家派', icon: '世家型火控计算机', tweak: (m) => ({ modifiers: m.modifiers!.map((x) => ({ ...x, value: r1(x.value * 1.05) })) }) },
    { key: 'senach_spore_sprayer_m', name: '瑟娜赫型中型孢酸喷射器', base: 'spore_sprayer_m', faction: 'oseria', sect: '瑟娜赫母巢', icon: '瑟娜赫型孢酸喷射器', tweak: (m) => ({ damage: scaleDmg(m.damage!, 1.05) }) },
    { key: 'oulu_remote_armor_m', name: '欧鲁型中型远程装甲修复器', base: 'remote_armor_m', faction: 'oseria', sect: '欧鲁母巢', icon: '欧鲁型远程装甲修复器', tweak: (m) => ({ params: { ...m.params!, armorRepair: Math.round(m.params!.armorRepair * 1.05) } }) },
    { key: 'kamos_afterburner_m', name: '卡莫斯型中型推进加力器', base: 'afterburner_m', faction: 'oseria', sect: '卡莫斯母巢', icon: '卡莫斯型推进加力器', tweak: () => ({ modifiers: [{ attr: 'maxSpeed', op: 'pct', value: 126 }] }) },
    { key: 'guardian_adaptive_hardener', name: '守护型自适应抗性增幅器', base: 'adaptive_hardener', faction: 'nomos', sect: '守护协议', icon: '守护型自适应抗性增幅器', tweak: (m) => ({ params: { resistAll: r1(m.params!.resistAll * 1.05) } }) },
    { key: 'reweave_warp_scrambler', name: '重织型短程跃迁抑制器', base: 'warp_scrambler', faction: 'nomos', sect: '重织协议', icon: '重织型短程跃迁抑制器', tweak: (m) => ({ params: { ...m.params!, range: Math.round(m.params!.range * 1.05) } }) },
    { key: 'inquiry_probe_launcher', name: '追问型探针发射器', base: 'probe_launcher', faction: 'nomos', sect: '追问协议', icon: '追问型探针发射器', tweak: (m) => ({ params: { ...m.params!, launcherMult: 1.05 } }) },
  ];
  return V.map((v) => {
    const b = all[v.base];
    if (!b) throw new Error(`派系变体 ${v.key} 的标准型 ${v.base} 不存在`);
    const { route: _r, rankRequired: _rk, ...rest } = b;
    void _r;
    void _rk;
    return {
      ...rest,
      ...v.tweak(b),
      key: v.key,
      name: v.name,
      icon: v.icon,
      grade: 'faction' as const,
      upgradeOf: v.base,
      faction: v.faction,
      sect: v.sect,
      price: b.price * 3,
      noRecipe: true,
      existing: false,
      note: `${v.sect}派系变体：只限效忠${v.faction}的角色使用，势力商店出售（不制造）`,
    };
  });
}

function scaleDmg(d: Dmg, k: number): Dmg {
  return { kin: r1(d.kin * k), therm: r1(d.therm * k), exp: r1(d.exp * k), cor: r1(d.cor * k) };
}

/** 少量远古科技型（3.7）：效果 +35%，另带独特效果（params 里的 unique*）。 */
export function ancient(all: Record<string, ModDef>): ModDef[] {
  const LIST: [string, Record<string, number>, string][] = [
    ['shield_booster_m', { uniqueResistAllPct: 5, uniqueResistS: 10 }, '每次回充附带 5% 全抗 10 s'],
    ['armor_repairer_m', { uniqueRepairBonusPct: 10 }, '每次修复额外 +10%（独特效果）'],
    ['rapid_gun_m', { uniqueDoubleEvery: 10 }, '每 10 次命中有一次伤害翻倍'],
    ['pulse_laser_m', { uniqueDoubleEvery: 10 }, '每 10 次命中有一次伤害翻倍'],
  ];
  return LIST.map(([base, uniq, note]) => {
    const b = all[base];
    const m = graded(b, 'anc', { price: MODULE_PRICE[b.size][2] * 2, skills: [...(all[`${base}_adv`]?.requiredSkills ?? [])], upgradeOf: null });
    return { ...m, params: { ...(m.params ?? {}), ...uniq }, mechanics: [...(m.mechanics ?? []), 'ancientUnique'], note: `远古科技型：${note}` };
  });
}

export function allModules(): ModDef[] {
  const base = [...weapons(), ...drones(), ...defense(), ...propulsion(), ...electronic(), ...engineering(), ...harvestAndScan(), ...rigs(), ...routeEquipment()];
  const byKey: Record<string, ModDef> = {};
  for (const m of base) {
    if (byKey[m.key]) throw new Error(`模块 key 重复：${m.key}`);
    byKey[m.key] = m;
  }
  const extra = [...factionVariants(byKey), ...ancient(byKey)];
  for (const m of extra) {
    if (byKey[m.key]) throw new Error(`模块 key 重复：${m.key}`);
    byKey[m.key] = m;
  }
  return [...base, ...extra];
}
