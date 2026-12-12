import { QUALITIES, specimen } from '@xj/shared/tech/spec';
import { primaryValue } from '@xj/shared/tech/display';
import { inventionTargets } from '@xj/shared/formulas/science';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildConfigAndMap, ConfigError } from './configBuilder';
import { buildTechCatalogue, installTechCatalogue } from '@xj/shared/tech/catalogue';
import { createHash } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const out = join(root, 'shared/generated/configPack.json');
const mapOut = join(root, 'shared/generated/starMap.json');

try {
  const { pack, starMap } = buildConfigAndMap(join(root, 'config'), { assetDir: join(root, '素材') });
  buildTechCatalogue(pack);
  pack.version = createHash('sha256').update(JSON.stringify(pack)).digest('hex').slice(0, 8);
  const check = installTechCatalogue(structuredClone(pack));
  for (const key of check.technology!.series) {
    const type = check.ships[key] ?? check.modules[key];
    const viaResearch = type.upgradeOf && inventionTargets(check, type.upgradeOf).includes(key);
    const viaRelic = Object.values(check.relic?.categories ?? {}).some((c) => c.products.includes(key));
    if (
      !check.npcMarket[key + '_bpo'] &&
      !viaResearch &&
      !viaRelic &&
      type.rankRequired == null &&
      !check.fusion?.designs[key] &&
      !check.factionShop['license_' + key]
    )
      throw Error('缺少首级蓝图获取途径 ' + key);
  }
  for (const key of check.technology!.designs) {
    if (
      !check.recipes[key] ||
      !check.items[key + '_bpo'] ||
      !check.items[key].tech ||
      !(check.ships[key] || check.modules[key])
    )
      throw new Error('科技目录不完整 ' + key);
    const type = check.ships[key] ?? check.modules[key];
    for (const skill of type.requiredSkills ?? []) if (!check.skills[skill.skill]) throw Error('缺少核心技能 ' + key);
    for (const k of Object.keys(check.recipes[key].inputs)) if (!check.items[k]) throw Error('缺少制作材料 ' + k);
    for (const q of QUALITIES) {
      const id = specimen(key, q, 5000);
      const [name, value] = primaryValue(check, id);
      if (!name || !Number.isFinite(value) || name === '效能系数') throw Error('主属性缺失 ' + id);
    }
  }
  console.log(
    '科技目录',
    check.technology!.series.length,
    '个系列',
    check.technology!.designs.length,
    '个设计',
    check.technology!.designs.length * QUALITIES.length,
    '个等级品质组合',
  );
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(pack, null, 1));
  writeFileSync(mapOut, JSON.stringify(starMap));
  console.log(
    `配置数据包已生成：版本 ${pack.version}，舰船 ${Object.keys(pack.ships).length}，模块 ${Object.keys(pack.modules).length}，NPC ${Object.keys(pack.npcs).length}`,
  );
  console.log(
    `星图数据包已生成：版本 ${starMap.version}，星域 ${Object.keys(starMap.regions).length}，星系 ${Object.keys(starMap.systems).length}，星球 ${Object.keys(starMap.planets).length}`,
  );
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(`配置校验失败：${e.message}`);
    process.exit(1);
  }
  throw e;
}
