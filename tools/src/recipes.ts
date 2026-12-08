import type { ConfigPack, ModuleFamily, ModuleSize, RecipeDef, ShipClassKey } from '@xj/shared/config/types';

/**
 * 配方生成与基准价推导（《技能与配方全表》2.1、2.2；《经济与产业设计》第 0 章、4.7；M2 工程决定 5、6）。
 * 生成结果写入 config/recipe/generated.yaml 后即为权威数据，此处只在 `npm run gen:recipes` 时运行。
 */

/** 工序溢价：制成品基准价 = 输入基准价之和 × 1.10（取整）。 */
export const PROCESS_PREMIUM = 1.1;
/** 生成后基准价与目标价的允许偏差（2.1 步骤 4；《数据与协议规格》3.1）。 */
export const MAX_PRICE_DEVIATION = 0.05;

/** M2 用到的配比类别。 */
export type RecipeCategory = 'shipStandard' | 'shipCivil' | 'moduleWeapon' | 'moduleDefense' | 'modulePropulsion' | 'moduleHarvest';

/**
 * 2.2 配比表（按价值占比，M2 用到的行）。
 * 标准型舰船：护卫到战列巡洋；民用舰；武器模块（动能、导弹，用铱钨）；防御模块（中间材料取陶瓷基体）；推进模块；采集模块。
 */
export const RECIPE_RATIOS: Record<RecipeCategory, Record<string, number>> = {
  shipStandard: { grey_iron: 0.27, red_copper: 0.2, silicon_crystal: 0.2, cobalt_silver: 0.16, iridium_tungsten: 0.11, glow_titanium: 0.06 },
  shipCivil: { grey_iron: 0.4, red_copper: 0.25, silicon_crystal: 0.15, cobalt_silver: 0.15, alloy_component: 0.05 },
  moduleWeapon: { red_copper: 0.25, silicon_crystal: 0.25, cobalt_silver: 0.2, iridium_tungsten: 0.2, circuit_board: 0.1 },
  moduleDefense: { grey_iron: 0.35, cobalt_silver: 0.25, iridium_tungsten: 0.25, ceramic_matrix: 0.15 },
  modulePropulsion: { cobalt_silver: 0.3, red_copper: 0.25, propellant: 0.25, magnetic_fluid: 0.2 },
  moduleHarvest: { grey_iron: 0.4, cobalt_silver: 0.3, silicon_crystal: 0.3 },
};

const MODULE_FAMILY_CATEGORY: Record<ModuleFamily, RecipeCategory> = {
  turret: 'moduleWeapon',
  missile: 'moduleWeapon',
  shieldExtender: 'moduleDefense',
  armorPlate: 'moduleDefense',
  afterburner: 'modulePropulsion',
  miner: 'moduleHarvest',
};

/** 4.7 标准型单次生产时间（s）；通用模块规格没写，取 30 分钟（工程决定 6）。 */
export const SHIP_BUILD_TIME_S: Record<ShipClassKey, number> = {
  frigate: 3_600,
  destroyer: 7_200,
  cruiser: 18_000,
  industrial: 14_400,
  mining: 28_800,
};
export const MODULE_BUILD_TIME_S: Record<ModuleSize, number> = { S: 1_200, M: 3_600, U: 1_800 };

/** 产品的配比类别：工业舰、采矿舰和采集船（harvestOnly）按民用舰，其余舰船按标准型；模块按 family。 */
export function recipeCategory(pack: Pick<ConfigPack, 'ships' | 'modules'>, productKey: string): RecipeCategory {
  const ship = pack.ships[productKey];
  if (ship) return ship.class === 'industrial' || ship.class === 'mining' || ship.harvestOnly ? 'shipCivil' : 'shipStandard';
  const mod = pack.modules[productKey];
  if (mod) return MODULE_FAMILY_CATEGORY[mod.family];
  throw new Error(`${productKey} 不是舰船或模块，无法生成配方`);
}

/** 单次生产时间（s）。 */
export function buildTimeS(pack: Pick<ConfigPack, 'ships' | 'modules'>, productKey: string): number {
  const ship = pack.ships[productKey];
  if (ship) return SHIP_BUILD_TIME_S[ship.class];
  const mod = pack.modules[productKey];
  if (mod) return MODULE_BUILD_TIME_S[mod.size];
  throw new Error(`${productKey} 不是舰船或模块`);
}

/** 四舍五入到 n 位有效数字。 */
export function roundSig(x: number, digits = 2): number {
  if (x === 0) return 0;
  const mag = Math.floor(Math.log10(Math.abs(x))) - digits + 1;
  const f = 10 ** mag;
  return Math.round(x / f) * f;
}

/** 材料数量：两位有效数字后取整，至少 1 个。 */
const materialQty = (x: number): number => Math.max(1, Math.round(roundSig(x)));

const priceOf = (pack: Pick<ConfigPack, 'items'>, key: string): number => {
  const it = pack.items[key];
  if (!it) throw new Error(`配方材料 ${key} 不在物品表里`);
  return it.basePrice;
};

/**
 * 按 2.1 步骤 1～4 生成配方：材料预算 = 目标价 ÷ 1.10，按 2.2 配比拆给各材料，数量 = 预算 ÷ 材料基准价、
 * 四舍五入到两位有效数字（取整、至少 1）；重算基准价偏差 > 5% 时调整用量最大的那种材料。
 * targets：产品 key → 目标基准价。材料基准价取 `pack.items`（矿物、可购材料手配）。
 */
export function generateRecipes(pack: Pick<ConfigPack, 'ships' | 'modules' | 'items'>, targets: Record<string, number>): RecipeDef[] {
  const out: RecipeDef[] = [];
  for (const product of Object.keys(targets).sort()) {
    const target = targets[product];
    const budget = target / PROCESS_PREMIUM;
    const ratios = RECIPE_RATIOS[recipeCategory(pack, product)];
    const inputs: Record<string, number> = {};
    for (const [mat, share] of Object.entries(ratios)) inputs[mat] = materialQty((budget * share) / priceOf(pack, mat));
    const value = (): number => Object.entries(inputs).reduce((s, [k, q]) => s + q * priceOf(pack, k), 0);
    const derived = Math.round(value() * PROCESS_PREMIUM);
    if (Math.abs(derived - target) / target > MAX_PRICE_DEVIATION) {
      const [big] = Object.entries(inputs).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
      const p = priceOf(pack, big);
      const others = value() - inputs[big] * p;
      inputs[big] = Math.max(1, Math.round((budget - others) / p));
    }
    out.push({ key: product, product, inputs, outputQuantity: 1, timeS: buildTimeS(pack, product) });
  }
  return out;
}

/**
 * 按依赖拓扑序推导基准价：不是任何配方产品的物品（原料）取 `items[k].basePrice`（手配）；
 * 制成品每件 = Σ（输入数量 × 输入基准价）× 1.10 ÷ 每批产量，取整。返回全部物品的基准价。
 * 配方引用不存在的物品或有循环依赖时抛错。
 */
export function deriveBasePrices(pack: Pick<ConfigPack, 'items' | 'recipes'>): Record<string, number> {
  const byProduct = new Map<string, RecipeDef>();
  for (const r of Object.values(pack.recipes)) byProduct.set(r.product, r);
  const prices: Record<string, number> = {};
  const visiting = new Set<string>();
  const resolve = (key: string): number => {
    if (key in prices) return prices[key];
    const recipe = byProduct.get(key);
    if (!recipe) {
      const it = pack.items[key];
      if (!it) throw new Error(`物品 ${key} 不存在`);
      return (prices[key] = it.basePrice);
    }
    if (visiting.has(key)) throw new Error(`配方循环依赖：${[...visiting, key].join(' → ')}`);
    visiting.add(key);
    let sum = 0;
    for (const [input, qty] of Object.entries(recipe.inputs)) sum += qty * resolve(input);
    visiting.delete(key);
    return (prices[key] = Math.round((sum * PROCESS_PREMIUM) / recipe.outputQuantity));
  };
  for (const key of new Set([...Object.keys(pack.items), ...byProduct.keys()])) resolve(key);
  return prices;
}
