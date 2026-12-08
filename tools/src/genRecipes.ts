import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { buildConfigPack, ConfigError, readTargets } from './configBuilder';
import { deriveBasePrices, generateRecipes } from './recipes';

/**
 * `npm run gen:recipes`：按《技能与配方全表》2.1、2.2 为所有写了 targetPrice、又不在 config/recipe/fixed.yaml 里的产品
 * 生成配方，写入 config/recipe/generated.yaml（M2 工程决定 5）。生成一次并提交，此后它就是权威数据，可手工微调；
 * 重新运行会覆盖手工改动。
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const configDir = join(root, 'config');
const out = join(configDir, 'recipe/generated.yaml');

try {
  // 不读旧的 generated.yaml：没有配方的产品暂以目标价作基准价
  const pack = buildConfigPack(configDir, { ignoreGenerated: true });
  const targets = readTargets(configDir);
  for (const k of Object.keys(pack.recipes)) delete targets[k];
  const recipes = generateRecipes(pack, targets);
  const prices = deriveBasePrices({ items: pack.items, recipes: Object.fromEntries(recipes.map((r) => [r.key, r])) });

  const header = [
    '# 由 `npm run gen:recipes` 按《技能与配方全表》2.1、2.2 生成（M2 工程决定 5）。生成一次并提交，此后为权威数据，可手工微调；',
    '# 重新生成会覆盖手工改动。config/recipe/fixed.yaml 里同 key 的配方优先。',
    '# 每行注释：产品中文名、目标价 → 按配方算出的基准价。',
    '',
  ].join('\n');
  const body = recipes
    .map((r) => {
      const note = `# ${pack.names[r.product] ?? r.product}：目标 ${targets[r.product]} → 基准价 ${prices[r.product]}`;
      return `${note}\n${stringify([r])}`;
    })
    .join('\n');
  writeFileSync(out, header + body);
  console.log(`配方已生成：${recipes.length} 个 → config/recipe/generated.yaml`);
  for (const r of recipes) {
    const dev = ((prices[r.product] - targets[r.product]) / targets[r.product]) * 100;
    console.log(`  ${pack.names[r.product] ?? r.product}：目标 ${targets[r.product]}，基准价 ${prices[r.product]}（${dev >= 0 ? '+' : ''}${dev.toFixed(2)}%）`);
  }
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(`配置校验失败：${e.message}`);
    process.exit(1);
  }
  throw e;
}
