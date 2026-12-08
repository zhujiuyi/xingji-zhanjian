import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildConfigAndMap, ConfigError } from './configBuilder';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const out = join(root, 'shared/generated/configPack.json');
const mapOut = join(root, 'shared/generated/starMap.json');

try {
  const { pack, starMap } = buildConfigAndMap(join(root, 'config'), { assetDir: join(root, '素材') });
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
