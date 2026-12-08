import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { generateKitRecipe, KIT_MATERIAL_FALLBACK_PRICE, kitPriceOf, loadStructureConfigRaw } from './config/structures';

/**
 * `npx tsx tools/src/genKitRecipes.ts`：按《技能与配方全表》2.1、2.2 为 M5 能建的建筑生成套件配方，
 * 写入 config/structureType/kitRecipes.yaml（M5 任务 4；规则同 M2 工程决定 5：生成一次并提交，此后为权威数据，可手工微调，
 * 重新运行会覆盖手工改动）。材料基准价取 config/itemType/ 下各表的 basePrice，还没有的材料（任务 3 新增的行星高级品）按 1.6 估价。
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const configDir = join(root, 'config');
const out = join(configDir, 'structureType/kitRecipes.yaml');

/** config/itemType 下各表（只看顶层 .yaml）的 key → basePrice */
function itemPrices(): Record<string, number> {
  const dir = join(configDir, 'itemType');
  const prices: Record<string, number> = {};
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.yaml')).sort()) {
    if (!statSync(join(dir, f)).isFile()) continue;
    const rows = (parse(readFileSync(join(dir, f), 'utf8')) ?? []) as { key?: string; basePrice?: number }[];
    for (const r of rows) if (r?.key && typeof r.basePrice === 'number') prices[r.key] = r.basePrice;
  }
  return prices;
}

const raw = loadStructureConfigRaw(configDir);
const known = itemPrices();
const priceOf = (k: string): number => {
  const p = known[k] ?? KIT_MATERIAL_FALLBACK_PRICE[k];
  if (p === undefined) throw new Error(`材料 ${k} 没有基准价`);
  return p;
};
const kitKeys = new Set(raw.kits.map((k) => k.key));
const types = raw.types.filter((t) => !t.later && kitKeys.has(t.kitItem));
const header = [
  '# 建筑套件配方（M5 任务 4）。由 `npx tsx tools/src/genKitRecipes.ts` 按《技能与配方全表》2.1、2.2 生成（规则同 M2 工程决定 5）；',
  '# 生成一次并提交，此后为权威数据，可手工微调；重新生成会覆盖手工改动。key = 套件 key（pack.recipes 里与舰船、模块配方并列）。',
  '# 配比：建筑预制模块 50%、防御工事组件 20%、能源核心 20%、合金构件 10%；时间按 4.7（小 1 天、中 3 天、大 7 天）；',
  '# 都要「建筑制造」1 级，大型要船坞（facility: shipyard）。材料不在物品表里时构建跳过该配方（任务 3 并行新增行星高级品）。',
  '# 每行注释：套件中文名、4.9 造价 → 按配方算出的基准价。',
  '',
].join('\n');
const names = (parse(readFileSync(join(configDir, 'names/m5-structures.yaml'), 'utf8')) ?? {}) as Record<string, string>;
const body = types
  .map((t) => {
    const r = generateKitRecipe(t, priceOf);
    const price = kitPriceOf(r, priceOf);
    console.log(`  ${names[r.key] ?? r.key}：造价 ${t.targetPrice}，基准价 ${price}（${(((price - t.targetPrice) / t.targetPrice) * 100).toFixed(2)}%）`);
    return `# ${names[r.key] ?? r.key}：造价 ${t.targetPrice} → 基准价 ${price}\n${stringify([r])}`;
  })
  .join('\n');
writeFileSync(out, header + body);
console.log(`套件配方已生成：${types.length} 个 → config/structureType/kitRecipes.yaml`);
