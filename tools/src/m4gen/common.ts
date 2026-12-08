/**
 * M4 任务 4 舰船与装备配置的生成辅助（`npx tsx tools/src/genM4Equipment.ts`）。
 * 只用来一次性生成重复结构；生成结果写进 config/ 后即为权威数据（可手工微调，重新生成会覆盖）。
 */

export type Size = 'S' | 'M' | 'L' | 'XL' | 'XXL' | 'U';
export type Slot = 'weapon' | 'active' | 'passive' | 'rig' | 'bay';
export type Grade = 'std' | 'imp' | 'adv' | 'anc' | 'faction';
export type Faction = 'xuanqiong' | 'yaoguang' | 'nomos' | 'oseria';
export type Route = 'tiebi' | 'yinglei' | 'huidun' | 'xiangwei' | 'huoti' | 'chongqun' | 'qianwang' | 'zhixie';
export interface Req {
  skill: string;
  level: number;
}
export interface Mod {
  attr: string;
  op: 'add' | 'pct';
  value: number;
  perLevel?: boolean;
}
export interface Dmg {
  kin: number;
  therm: number;
  exp: number;
  cor: number;
}

/** 生成用的模块定义（写 YAML 时去掉生成专用字段）。 */
export interface ModDef {
  key: string;
  name: string;
  family: string;
  size: Size;
  slotType: Slot;
  cpu: number;
  power: number;
  cycleTime?: number;
  energyCost?: number;
  damage?: Dmg;
  optimal?: number;
  falloff?: number;
  tracking?: number;
  weaponSig?: number;
  missile?: { speed: number; flightTime: number; explosionRadius: number; explosionVelocity: number };
  /** 主效果修正器（随等级放大） */
  modifiers?: Mod[];
  /** 副作用修正器（不随等级放大） */
  side?: Mod[];
  harvest?: { m3: number; range: number; kind?: 'ore' | 'deep' | 'ice' | 'gas' };
  limitGroup?: string;
  requiredSkills?: Req[];
  requiresRole?: string[];
  forbidRole?: string[];
  mechanics?: string[];
  params?: Record<string, number>;
  /** 随等级放大的参数键 */
  scale?: string[];
  icon: string;
  volume?: number;
  bay?: 'drone' | 'hangar' | 'deploy';
  rigCost?: number;
  /** 目标价（有配方）或基准价（noRecipe） */
  price: number;
  noRecipe?: boolean;
  grade: Grade;
  upgradeOf?: string;
  faction?: Faction;
  route?: Route;
  rankRequired?: number;
  sect?: string;
  /** 已在 M0～M2 配置里（只用来派生改进型、先进型，不重复输出） */
  existing?: boolean;
  /** YAML 注释 */
  note?: string;
}

/** 《技能与配方全表》2.3 模块目标价：标准 / 改进 / 先进。 */
export const MODULE_PRICE: Record<Size, number[]> = {
  S: [5_000, 50_000, 250_000],
  M: [30_000, 300_000, 1_500_000],
  L: [150_000, 1_500_000, 7_500_000],
  XL: [3_000_000, 30_000_000],
  XXL: [30_000_000],
  U: [20_000, 200_000, 1_000_000],
};
/** 改装件（2.3）：小 3 万、中 15 万、大 60 万。 */
export const RIG_PRICE: Partial<Record<Size, number>> = { S: 30_000, M: 150_000, L: 600_000 };
/** 路线专属装备：同尺寸、同等级的 1.5 倍（2.3）。 */
export const ROUTE_EQUIP_MULT = 1.5;

/** 尺寸中文前缀（模块名“等级 + 尺寸 + 名称”，3.1）。 */
export const SIZE_NAME: Record<Size, string> = { S: '小型', M: '中型', L: '大型', XL: '旗舰', XXL: '超级', U: '' };
/** 图标文件名里的尺寸后缀（`速射炮_小型`）。 */
export const SIZE_ICON: Record<Size, string> = { S: '小型', M: '中型', L: '大型', XL: '旗舰', XXL: '超级', U: '' };
export const SIZE_KEY: Record<Size, string> = { S: 's', M: 'm', L: 'l', XL: 'xl', XXL: 'xxl', U: '' };

/** 等级参数（《舰船装配与战斗设计》3.7）：改进型效果 +12%、占用 +5%；先进型 +25%、+20%；远古科技型 +35%、+25%。 */
export const GRADE_INFO = {
  imp: { mult: 1.12, fit: 1.05, prefix: '改进型', suffix: '_imp' },
  adv: { mult: 1.25, fit: 1.2, prefix: '先进型', suffix: '_adv' },
  anc: { mult: 1.35, fit: 1.25, prefix: '远古科技型', suffix: '_anc' },
} as const;

export const r1 = (x: number): number => Math.round(x * 10) / 10;
export const r2 = (x: number): number => Math.round(x * 100) / 100;
export const r4 = (x: number): number => Math.round(x * 10_000) / 10_000;
/** 两位有效数字（价格、血量等取整用）。 */
export function sig2(x: number): number {
  if (x === 0) return 0;
  const mag = Math.floor(Math.log10(Math.abs(x))) - 1;
  const f = 10 ** mag;
  return Math.round(x / f) * f;
}
export function sig3(x: number): number {
  if (x === 0) return 0;
  const mag = Math.floor(Math.log10(Math.abs(x))) - 2;
  const f = 10 ** mag;
  return Math.round(x / f) * f;
}

/** 派生改进型、先进型、远古科技型：效果按倍数放大，占用按倍数放大，名字加前缀，key 加后缀。 */
export function graded(base: ModDef, g: 'imp' | 'adv' | 'anc', o: { price: number; skills?: Req[]; upgradeOf?: string | null; extra?: Partial<ModDef> }): ModDef {
  const gi = GRADE_INFO[g];
  const k = gi.mult;
  const out: ModDef = {
    ...base,
    key: `${base.key}${gi.suffix}`,
    name: `${gi.prefix}${base.name}`,
    cpu: Math.round(base.cpu * gi.fit),
    power: base.power >= 10 ? Math.round(base.power * gi.fit) : base.power,
    price: o.price,
    grade: g,
    existing: false,
    note: undefined,
  };
  if (o.upgradeOf !== null) out.upgradeOf = o.upgradeOf ?? base.key;
  else delete out.upgradeOf;
  if (o.skills) out.requiredSkills = o.skills;
  if (base.damage) out.damage = { kin: r1(base.damage.kin * k), therm: r1(base.damage.therm * k), exp: r1(base.damage.exp * k), cor: r1(base.damage.cor * k) };
  if (base.harvest) out.harvest = { ...base.harvest, m3: r1(base.harvest.m3 * k) };
  if (base.modifiers) out.modifiers = base.modifiers.map((m) => ({ ...m, value: r1(m.value * k) }));
  if (base.params && base.scale) {
    const p = { ...base.params };
    for (const s of base.scale) if (p[s] !== undefined) p[s] = r2(p[s] * k);
    out.params = p;
  }
  return { ...out, ...(o.extra ?? {}) };
}

export const kinMix = (total: number): Dmg => ({ kin: r1(total * 0.7), therm: 0, exp: r1(total * 0.3), cor: 0 });
export const therm = (total: number): Dmg => ({ kin: 0, therm: r1(total), exp: 0, cor: 0 });
export const expl = (total: number): Dmg => ({ kin: 0, therm: 0, exp: r1(total), cor: 0 });
export const corr = (total: number): Dmg => ({ kin: 0, therm: 0, exp: 0, cor: r1(total) });
export const pureKin = (total: number): Dmg => ({ kin: r1(total), therm: 0, exp: 0, cor: 0 });

/** 势力 → 两条路线、外观族（植入体图标）、路线技能。 */
export const ROUTES: Record<Route, { faction: Faction; skill: string; name: string }> = {
  tiebi: { faction: 'xuanqiong', skill: 'heavy_gun_hull', name: '铁壁' },
  yinglei: { faction: 'xuanqiong', skill: 'fortress_engineering', name: '营垒' },
  huidun: { faction: 'yaoguang', skill: 'photonic_hull', name: '辉盾' },
  xiangwei: { faction: 'yaoguang', skill: 'phase_theory', name: '相位' },
  huoti: { faction: 'oseria', skill: 'symbiotic_hull', name: '活体' },
  chongqun: { faction: 'oseria', skill: 'brood_theory', name: '虫群' },
  qianwang: { faction: 'nomos', skill: 'stealth_systems', name: '潜网' },
  zhixie: { faction: 'nomos', skill: 'machine_protocol', name: '智械' },
};
export const FACTION_ZH: Record<Faction, string> = { xuanqiong: '玄穹', yaoguang: '曜光', nomos: '诺摩斯', oseria: '奥瑟里亚' };
/** 专属装备按尺寸随哪一级专属舰蓝图发放：小 → 公民 1，中 → 男爵 3，大 → 子爵 4，旗舰 → 侯爵 6，超级 → 公爵 7。 */
export const RANK_BY_SIZE: Record<Size, number> = { S: 1, M: 3, L: 4, XL: 6, XXL: 7, U: 1 };
