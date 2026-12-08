import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ITEM_ICON_DIR, itemIconPath, loadConfigPack, oreTextureName } from '@xj/shared/config/pack';
import type { StarMap } from '@xj/shared/world/starMap';
import { starVisual } from '@xj/shared/world/systemLayout';

/**
 * 素材导入（《技术方案》3.10 的 M0 版本）：把用到的 .glb、贴图、图标复制到 client/public/assets/，
 * 写出 manifest.json，并列出缺失清单。减面、KTX2 压缩在 M1 以后接入（目前模型都是 Blender 生成的低面数模型）。
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const src = join(root, '素材');
const out = join(root, 'client/public/assets');

interface Manifest {
  models: Record<string, string>;
  textures: Record<string, string>;
  icons: Record<string, string>;
  missing: string[];
}

const manifest: Manifest = { models: {}, textures: {}, icons: {}, missing: [] };

function copy(from: string, toRel: string): boolean {
  if (!existsSync(from)) return false;
  const to = join(out, toRel);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  return true;
}

const pack = loadConfigPack();

// 舰船模型
for (const ship of Object.values(pack.ships)) {
  // 默认外观 + 四套势力外观
  for (const model of new Set([ship.model, ...Object.values(ship.skins ?? {})])) {
    const rel = `models/${model}.glb`;
    if (copy(join(src, '舰船', `${model}.glb`), rel)) manifest.models[model] = rel;
    else manifest.missing.push(`舰船/${model}.glb`);
    const icon = `icons/ships/${model}.png`;
    if (copy(join(src, '图标/舰船', `${model}.png`), icon)) manifest.icons[model] = icon;
  }
}

// 场景物体和贴图：从星图收集（恒星、行星、天空盒、星门、空间站、小行星带、信标）
const sceneModels = new Set<string>(['信号点信标', '小行星_圆', '小行星_尖', '小行星_长', '星门', '星门_激活中']);
const textures = new Set<string>();
const map = JSON.parse(readFileSync(join(root, 'shared/generated/starMap.json'), 'utf8')) as StarMap;
for (const sys of Object.values(map.systems)) {
  textures.add(sys.skybox);
  textures.add(starVisual(sys.star));
}
for (const p of Object.values(map.planets)) textures.add(p.visual);
// 小行星矿种贴图（M2）：矿种_<矿石中文名>
for (const it of Object.values(pack.items)) if (it.category === 'ore') textures.add(oreTextureName(pack, it.key));
for (const st of Object.values(pack.stations)) sceneModels.add(st.model);
for (const m of sceneModels) {
  const rel = `models/${m}.glb`;
  if (copy(join(src, '场景物体', `${m}.glb`), rel)) manifest.models[m] = rel;
  else manifest.missing.push(`场景物体/${m}.glb`);
}
for (const t of textures) {
  const rel = `textures/${t}.png`;
  if (copy(join(src, '贴图', `${t}.png`), rel)) manifest.textures[t] = rel;
  else manifest.missing.push(`贴图/${t}.png`);
}

// 装备 PNG 图标：文件名由构建工具写进 ItemType.icon（“小型速射炮” → `速射炮_小型`，《技术方案》3.10）
for (const m of Object.values(pack.modules)) {
  const file = pack.items[m.key]?.icon;
  const rel = `icons/modules/${m.key}.png`;
  if (file && copy(join(src, '图标/装备', `${file}.png`), rel)) manifest.icons[`装备/${m.key}`] = rel;
}

// 物品 PNG 图标（M2：矿石、矿物、材料、蓝图、货箱），图标键 `物品/<物品 key>`
for (const it of Object.values(pack.items)) {
  if (ITEM_ICON_DIR[it.category] !== '物品') continue;
  const rel = `icons/items/${it.key}.png`;
  if (copy(join(src, '图标', itemIconPath(it) + '.png'), rel)) manifest.icons[`物品/${it.key}`] = rel;
  else manifest.missing.push(`图标/${itemIconPath(it)}.png`);
}

// 界面和舰级 SVG 图标（全部）
for (const sub of ['界面', '舰级']) {
  const dir = join(src, '图标', sub);
  if (!existsSync(dir)) continue;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.svg') || !statSync(join(dir, f)).isFile()) continue;
    const key = f.slice(0, -4);
    const rel = `icons/${sub === '界面' ? 'ui' : 'class'}/${f}`;
    if (copy(join(dir, f), rel)) manifest.icons[`${sub}/${key}`] = rel;
  }
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 1));
console.log(
  `素材导入完成：模型 ${Object.keys(manifest.models).length}，贴图 ${Object.keys(manifest.textures).length}，图标 ${Object.keys(manifest.icons).length}`,
);
if (manifest.missing.length) console.log(`缺失（将用简单几何体占位）：\n  ${manifest.missing.join('\n  ')}`);
