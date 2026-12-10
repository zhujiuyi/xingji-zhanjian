import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PORTRAIT_NUMBERS, PORTRAIT_STYLES, portraitAssetName } from '@xj/shared/appearance/types';
import { factionModuleIcon, ITEM_ICON_DIR, itemIconPath, loadConfigPack, oreTextureName } from '@xj/shared/config/pack';
import { FACTIONS, FACTION_NAME } from '@xj/shared/config/types';
import { baseOreKey, depositKind, iceVisualName } from '@xj/shared/resource/config';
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
  if (statSync(from).size < 1024 && readFileSync(from, 'utf8').startsWith('version https://git-lfs.github.com/spec/v1')) {
    throw new Error(`素材仍是 Git LFS 指针，先运行 git lfs pull：${from}`);
  }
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

// 原住威胁舰与固定建筑可以复用装配舰体，但各自使用正式外观。
for (const npc of Object.values(pack.npcs)) {
  const name = npc.visual;
  if (!name || manifest.models[name]) continue;
  const dir = npc.kind === 'structure' ? '场景物体' : '舰船';
  const model = `models/${name}.glb`;
  if (copy(join(src, dir, name + '.glb'), model)) manifest.models[name] = model;
  else manifest.missing.push(`${dir}/${name}.glb`);
  const icon = `icons/ships/${name}.png`;
  if (copy(join(src, '图标/舰船', name + '.png'), icon)) manifest.icons[name] = icon;
}

// 场景物体和贴图：从星图收集（恒星、行星、天空盒、星门、空间站、小行星带、信标）
const sceneModels = new Set<string>(['信号点信标', '小行星_圆', '小行星_尖', '小行星_长', '星门', '星门_激活中']);
const textures = new Set<string>();
const resources = pack.resourceCatalog;
const map = JSON.parse(readFileSync(join(root, 'shared/generated/starMap.json'), 'utf8')) as StarMap;
for (const sys of Object.values(map.systems)) {
  textures.add(sys.skybox);
  textures.add(starVisual(sys.star));
}
for (const environment of Object.values(pack.worldEvent.rift.environments)) textures.add(environment.skybox);
for (const p of Object.values(map.planets)) textures.add(p.visual);
// 小行星矿种贴图（M2）：矿种_<矿石中文名>
for (const it of Object.values(pack.items)) {
  if (it.category === 'ore' && (!resources || depositKind(resources, it.key) === 'ore')) {
    textures.add(oreTextureName(pack, resources ? baseOreKey(resources, it.key) : it.key));
  }
}
if (resources) {
  for (const key of Object.keys(resources.ice.types)) sceneModels.add(iceVisualName(pack.names[key]));
  for (const gas of Object.values(resources.gas.types)) textures.add(gas.texture);
}
for (const st of Object.values(pack.stations)) sceneModels.add(st.model);
// 玩家建筑（M5/M6）：模型 <model>_<势力中文名>（服务器快照 visual，见 structureService），图标同名在 素材/图标/建筑/
const factionNames = Object.values(FACTION_NAME);
const buildingIcons = new Set<string>();
for (const t of Object.values(pack.structureTypes ?? {})) {
  if (!t.model) continue;
  for (const f of factionNames) {
    sceneModels.add(`${t.model}_${f}`);
    buildingIcons.add(`${t.model}_${f}`);
  }
}
// 攻防与 NPC 世界的场景物体：行星护盾发生器、占领装置、NPC 边境据点按势力出四套；《场景与图标美术提示词》里的其余物体
for (const base of ['行星护盾发生器', '占领装置', '边境据点']) for (const f of factionNames) sceneModels.add(`${base}_${f}`);
for (const f of factionNames) buildingIcons.add(`行星护盾发生器_${f}`).add(`占领装置_${f}`);
for (const m of ['无旗者据点', '据点炮台', '织纹炮台', '荒潮之心', '中枢残骸', '环星巨城残段', '苏醒信标', '遗迹容器', '数据容器', '密封货箱', '货柜'])
  sceneModels.add(m);
for (let lv = 1; lv <= 5; lv++) sceneModels.add(`荒巢巢穴_${lv}级`);
for (const size of ['小', '中', '大', '旗舰']) sceneModels.add(`舰船残骸_${size}`);
for (const m of sceneModels) {
  const rel = `models/${m}.glb`;
  if (copy(join(src, '场景物体', `${m}.glb`), rel)) manifest.models[m] = rel;
  else manifest.missing.push(`场景物体/${m}.glb`);
}
// 场景物体目录里其余模型（无人机、舰载机、导弹、营垒部署件、信标塔、冰山等）也一并导入，客户端按名字取用；不进缺失清单
for (const f of existsSync(join(src, '场景物体')) ? readdirSync(join(src, '场景物体')) : []) {
  if (!f.endsWith('.glb')) continue;
  const m = f.slice(0, -4);
  if (manifest.models[m]) continue;
  const rel = `models/${m}.glb`;
  if (copy(join(src, '场景物体', f), rel)) manifest.models[m] = rel;
}
// 建筑 PNG 图标，图标键 `建筑/<model>_<势力中文名>`
for (const name of buildingIcons) {
  const rel = `icons/buildings/${name}.png`;
  if (copy(join(src, '图标/建筑', `${name}.png`), rel)) manifest.icons[`建筑/${name}`] = rel;
  else manifest.missing.push(`图标/建筑/${name}.png`);
}
for (const t of textures) {
  const rel = `textures/${t}.png`;
  if (copy(join(src, '贴图', `${t}.png`), rel)) manifest.textures[t] = rel;
  else manifest.missing.push(`贴图/${t}.png`);
}

// 装备 PNG 图标：文件名由构建工具写进 ItemType.icon（“小型速射炮” → `速射炮_小型`，《技术方案》3.10）
const moduleSkins = new Set<string>();
for (const m of Object.values(pack.modules)) {
  const file = pack.items[m.key]?.icon;
  const rel = `icons/modules/${m.key}.png`;
  if (file && copy(join(src, '图标/装备', `${file}.png`), rel)) manifest.icons[`装备/${m.key}`] = rel;
  for (const faction of FACTIONS) {
    const skin = factionModuleIcon(m, faction);
    if (skin) moduleSkins.add(skin);
  }
}
for (const skin of moduleSkins) {
  const rel = `icons/modules/skins/${skin}.png`;
  if (copy(join(src, '图标/装备', `${skin}.png`), rel)) manifest.icons[`装备外观/${skin}`] = rel;
  else manifest.missing.push(`图标/装备/${skin}.png`);
}
const tacticalModels = new Set([...moduleSkins, ...Object.values(pack.modules)
  .filter((module) => module.family === 'deployable' && module.icon).map((module) => module.icon!)]);
for (const visual of tacticalModels) {
  const rel = `models/${visual}.glb`;
  if (copy(join(src, '场景物体', `${visual}.glb`), rel) || copy(join(src, '舰船', `${visual}.glb`), rel)) manifest.models[visual] = rel;
  else manifest.missing.push(`舰载战术/${visual}.glb`);
}

// 物品 PNG 图标（M2：矿石、矿物、材料、蓝图、货箱；建筑套件取 图标/建筑/ 下的建筑图标），图标键 `物品/<物品 key>`
for (const it of Object.values(pack.items)) {
  if (ITEM_ICON_DIR[it.category] !== '物品' && it.category !== 'structureKit') continue;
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

for (const faction of FACTIONS) for (const style of PORTRAIT_STYLES) for (const index of PORTRAIT_NUMBERS) {
  const photo = `${portraitAssetName(faction, `${style}-${index}`)}.png`;
  if (!copy(join(src, '头像立绘', photo), `portraits/${photo}`)) manifest.missing.push(`头像立绘/${photo}`);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 1));
console.log(
  `素材导入完成：模型 ${Object.keys(manifest.models).length}，贴图 ${Object.keys(manifest.textures).length}，图标 ${Object.keys(manifest.icons).length}`,
);
if (manifest.missing.length) console.log(`缺失（将用简单几何体占位）：\n  ${manifest.missing.join('\n  ')}`);
