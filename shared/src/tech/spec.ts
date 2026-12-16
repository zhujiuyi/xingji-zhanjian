import type { ConfigPack, ItemType, ModuleType, ShipType } from '../config/types';

export const TIERS = [1, 2, 3, 4, 5] as const;
export const QUALITIES = [0, 1, 2, 3, 4] as const;
export const QUALITY_NAMES = ['普通', '优良', '精制', '卓越', '传奇'] as const;
export const COLORS = ['灰', '绿', '蓝', '紫', '金'] as const;
export const QUALITY_COLORS = ['#abb8c6', '#41d69b', '#50a4ff', '#b58aff', '#f2b64f'] as const;
export const TIER_STEP = 1.2;
export const TIER_PRICE_FACTORS = [1, 1.6, 2.5, 4, 6.5] as const;
export const TIER_RECIPE_EXTRAS = [0, 0, 0.6, 0.9, 1.5, 2.5] as const;
export const BANDS = [
  [10000, 10500],
  [10400, 11000],
  [10900, 11800],
  [11600, 12400],
  [12480, 13200],
] as const;
export const TIME_FACTORS = [1, 1.1, 1.35, 1.75, 2.5] as const;
export const MATERIALS = ['calibration_plate', 'resonant_array', 'datum_core'] as const;
const EXTRA = [
  [0, 0, 0],
  [3, 0, 0],
  [5, 1, 0],
  [6, 3, 1],
  [8, 6, 2],
];
export const AXE_NAMES = ['斧钺', '逐锋', '截潮', '贯星', '天衡'];
export const COURIER_NAMES = ['驿舟', '驿舟·行川', '驿舟·巡渡', '驿舟·星桥', '驿舟·长河'];
export type Quality = (typeof QUALITIES)[number];
export interface TechSpec {
  series: string;
  tier: number;
  design: string;
  quality: Quality;
  roll: number;
  serial?: string;
  basis: number;
}
export interface TechCatalogue {
  version: number;
  series: string[];
  designs: string[];
}
export const validQuality = (n: unknown): n is Quality => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 4;
export const validRoll = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 10000;
export const roundStat = (v: number) => Math.round(v * 100 + 1e-8) / 100;
export const designOf = (key: string) => key.split('~', 1)[0];
export const baseOf = (key: string) =>
  designOf(key)
    .replace(/_(imp|adv|t4|t5)$/, '')
    .replace(/^miner$/, 'miner_std');
export function designKey(series: string, tier: number): string {
  if (!Number.isInteger(tier) || tier < 1 || tier > 5) throw new Error('非法科技等级');
  if (tier === 1) return series;
  return (series === 'miner_std' && tier <= 3 ? 'miner' : series) + ['', '', '_imp', '_adv', '_t4', '_t5'][tier];
}
// 型号 + 品质 + 万分位 + 出生标识。整个标识随原有物品流水、仓库、邮包和舰船快照传递。
export function specimen(design: string, quality: Quality, roll: number, serial?: string) {
  if (
    !validQuality(quality) ||
    !validRoll(roll) ||
    !design ||
    design.includes('~') ||
    (serial !== undefined && !/^[jn][0-9]+[.][0-9]+$/.test(serial))
  )
    throw new Error('非法成品规格');
  return !quality && !roll && !serial ? design : design + '~' + quality + '~' + roll + (serial ? '~' + serial : '');
}
export function parseSpec(key: string, designs: Record<string, ItemType>): TechSpec | undefined {
  if (key.length > 150) return;
  const [design, q, r, id, extra] = key.split('~');
  const d = designs[design]?.tech;
  if (!d || !q || !r || extra !== undefined) return;
  const quality = Number(q),
    roll = Number(r);
  if (!validQuality(quality) || !validRoll(roll) || (id !== undefined && !/^[jn][0-9]+[.][0-9]+$/.test(id))) return;
  if (specimen(design, quality, roll, id) !== key) return;
  return { ...d, quality, roll, serial: id };
}
/** 金色和下一 T 的绿色先归到同一套整数系数，再进行一次四舍五入。 */
export function factor(tier: number, quality: Quality, roll: number) {
  if (quality === 4) {
    tier++;
    quality = 1;
  }
  const [low, high] = BANDS[quality];
  return (TIER_STEP ** (tier - 1) * (low * 10000 + (high - low) * roll)) / 1e8;
}
export const statValue = (base: number, tier: number, q: Quality, roll: number) => roundStat(base * factor(tier, q, roll));
export function techText(t: TechSpec) {
  return (
    'T' + t.tier + ' · ' + COLORS[t.quality] + '色' + QUALITY_NAMES[t.quality] + ' · ' + (t.roll / 100).toFixed(2) + '%'
  );
}
/** 10 万币以内线性放大，超过 10 万币按 0.65 次幂平滑收敛，避免大型舰与旗舰品质材料天文数字。 */
export function qualityUnits(basis: number) {
  const linear = Math.max(1, basis / 5000);
  const pivot = 20;
  const scaled = linear <= pivot ? linear : pivot * (linear / pivot) ** 0.65;
  return Math.max(1, Math.round(scaled));
}
export function extraMaterials(t: TechSpec, quality: Quality, runs = 1) {
  const units = qualityUnits(t.basis);
  return Object.fromEntries(
    MATERIALS.flatMap((k, i) => (EXTRA[quality][i] ? [[k, units * runs * EXTRA[quality][i]]] : [])),
  ) as Record<string, number>;
}
export function productionPlan(
  p: Pick<ConfigPack, 'items'>,
  product: string,
  quality: Quality,
  runs: number,
  base: Record<string, number>,
  seconds: number,
) {
  const tech = p.items[product]?.tech;
  const materials = { ...base };
  if (!tech) return { materials, timeS: seconds };
  for (const [key, n] of Object.entries(extraMaterials(tech, quality, runs))) materials[key] = (materials[key] ?? 0) + n;
  return { materials, timeS: Math.ceil(seconds * TIME_FACTORS[quality]) };
}
export const bookKey = (key: string) =>
  key
    .split('~')
    .slice(0, 2)
    .join('~')
    .replace(/~0$/, '')
    .replace(/~([1-4])$/, '~$1~0');
export function rollMatches(buy: string, sell: string) {
  const b = buy.split('~'),
    s = sell.split('~');
  return bookKey(buy) === bookKey(sell) && Number(s[2] ?? 0) >= Number(b[2] ?? 0);
}
export function requiresShipyard(p: Pick<ConfigPack, 'ships' | 'recipes'>, key: string) {
  return (
    p.recipes[key]?.facility === 'shipyard' ||
    ['miningCapital', 'dreadnought', 'carrier', 'supercarrier', 'titan'].includes(p.ships[key]?.class)
  );
}
export function canInstall(ship: ShipType, module: ModuleType) {
  return (module.tech?.tier ?? 1) <= (ship.tech?.tier ?? 1);
}
export function materialMatches(p: Pick<ConfigPack, 'items'>, requested: string, actual: string) {
  if (requested === actual) return true;
  const t = p.items[actual]?.tech;
  return !!t && t.quality === 0 && t.design === requested;
}
export function materialStock(p: Pick<ConfigPack, 'items'>, stock: Record<string, number>) {
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(stock)) {
    const t = p.items[k]?.tech;
    const id = t?.quality === 0 ? t.design : k;
    out[id] = (out[id] ?? 0) + n;
  }
  return out;
}
export function blueprintType(pack: Pick<ConfigPack, 'items'>, product: string) {
  const name = designOf(product) + '_bpo';
  return pack.items[name]?.blueprintOf === designOf(product) ? name : null;
}
