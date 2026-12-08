import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildConfigPack, ConfigError } from './configBuilder';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const out = join(root, 'shared/generated/configPack.json');

try {
  const pack = buildConfigPack(join(root, 'config'), { assetDir: join(root, '素材') });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(pack, null, 1));
  console.log(
    `配置数据包已生成：版本 ${pack.version}，舰船 ${Object.keys(pack.ships).length}，模块 ${Object.keys(pack.modules).length}，NPC ${Object.keys(pack.npcs).length}`,
  );
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(`配置校验失败：${e.message}`);
    process.exit(1);
  }
  throw e;
}
