import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { designFor } from './assets/foundry/catalog';
import { project } from './assets/foundry/portrait';
import { generatedIcon, generatedModel, sceneLengths } from './assets/foundry/inventory';
import sharp from 'sharp';
import { parse as parseYaml } from 'yaml';
import type { AssetManifest, Livery } from '@xj/shared/assetManifest';
import { PORTRAIT_NUMBERS, PORTRAIT_STYLES, portraitAssetName } from '@xj/shared/appearance/types';
import { factionModuleIcon, ITEM_ICON_DIR, itemIconPath, loadConfigPack, oreTextureName } from '@xj/shared/config/pack';
import { FACTIONS, FACTION_NAME } from '@xj/shared/config/types';
import { baseOreKey, depositKind, iceVisualName } from '@xj/shared/resource/config';
import type { StarMap } from '@xj/shared/world/starMap';
import { starVisual } from '@xj/shared/world/systemLayout';
import type { ShipType } from '@xj/shared/config/types';
import { writeInspectPage, type InspectModel } from './assets/inspectPage';
import { type AttachEntry, type ModelCorrection, type ModelTier, sceneTier, shipTier, TIER_LABEL, triangleBudget } from './assets/modelMath';
import { ktx2FailureReason, type ModelJob, processModel } from './assets/modelPipeline';

/**
 * 素材导入（《技术方案》3.10）：按登记表生成模型和缩略图，再缩放、减面、生成两级低模并压缩。
 * 同型不同涂装共用几何体。指定 XJ_ASSET_SRC 时可用外部 GLB 和图标覆盖对应名称。
 * 输出目录 client/public/assets/，含 manifest.json 和模型检查页 inspect.html。
 */
const started = Date.now();
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const src = process.env.XJ_ASSET_SRC ? resolve(process.env.XJ_ASSET_SRC) : join(root, '素材');
const out = join(root, 'client/public/assets');
const args = process.argv.slice(2);
const pipelineOptions = { ktx2: !args.includes('--no-ktx2'), meshopt: !args.includes('--no-meshopt'), webp: !args.includes('--no-webp') };

const manifest: Required<AssetManifest> = { models: {}, textures: {}, icons: {}, missing: [], lods: {}, attachPoints: {}, liveries: {} };

function assertNotLfsPointer(file: string): void {
  if (statSync(file).size < 1024 && readFileSync(file, 'utf8').startsWith('version https://git-lfs.github.com/spec/v1')) {
    throw new Error(`素材仍是 Git LFS 指针，先运行 git lfs pull（或用 XJ_ASSET_SRC 指向已下载的素材目录）：${file}`);
  }
}

function copy(from: string, toRel: string): boolean {
  if (!existsSync(from)) return false;
  assertNotLfsPointer(from);
  const to = join(out, toRel);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  return true;
}

const pack = loadConfigPack();

// —— 模型：先登记，最后统一走流水线 ——
interface ModelMeta {
  tier: ModelTier;
  targetLength: number | null;
  weaponCount: number;
  engines: boolean;
}
const readYaml = <T>(file: string): T | null => (existsSync(file) ? ((parseYaml(readFileSync(file, 'utf8')) as T) ?? null) : null);
const attachYaml = readYaml<Record<string, AttachEntry>>(join(src, '挂点.yaml')) ?? {};
const corrections = readYaml<Record<string, ModelCorrection>>(join(src, '模型校正.yaml')) ?? {};
const modelJobs = new Map<string, ModelJob & { dir: string; tier: ModelTier; srcBytes: number; procedural: boolean }>();
const renderedPaths = new Set<string>();

/** 渲染目标先登记，在统一处理母模时写入。无需预先存在旧的 PNG 或输出目录。 */
function modelIcon(dir: string, name: string, rel: string) {
  const from = join(src, '图标', dir, name + '.png');
  if (generatedIcon(dir, name) && !(process.env.XJ_ASSET_SRC && existsSync(from))) {
    renderedPaths.add(rel);
    return true;
  }
  return copy(from, rel);
}

/** 登记一个模型（文件不存在返回 false）。同名只登记一次。 */
function addModel(name: string, file: string, meta: ModelMeta): boolean {
  const dir = basename(dirname(file));
  const procedural = generatedModel(dir, name) && !(process.env.XJ_ASSET_SRC && existsSync(file));
  if (!procedural) {
    if (!existsSync(file)) return false;
    assertNotLfsPointer(file);
  }
  if (!modelJobs.has(name)) {
    modelJobs.set(name, {
      name, src: file, dir, tier: meta.tier, procedural, srcBytes: procedural ? 0 : statSync(file).size,
      budget: triangleBudget(meta.tier), targetLength: meta.targetLength ?? (procedural ? sceneLengths.get(name) ?? null : null),
      weaponCount: meta.weaponCount, engines: meta.engines,
      correction: corrections[name], attach: attachYaml[name],
    });
  }
  manifest.models[name] = `models/${name}.glb`;
  return true;
}

const shipMeta = (ship: ShipType | undefined, fallback: ModelTier = 'medium'): ModelMeta => ({
  tier: ship ? shipTier(ship.class) : fallback,
  targetLength: ship?.lengthM ?? null,
  weaponCount: ship?.slots.weapon ?? 0,
  engines: true,
});
// 场景物体的面数档位与武器槽：NPC 空间站和大型建筑按“大型空间站”，建筑炮台位数作为开火点数
const stationModels = new Set(Object.values(pack.stations).map((st) => st.model));
const largeScene = new Set<string>(stationModels);
const structureWeapons = new Map<string, number>();
for (const t of Object.values(pack.structureTypes ?? {})) {
  if (!t.model) continue;
  for (const f of Object.values(FACTION_NAME)) {
    if (t.size === 'L') largeScene.add(`${t.model}_${f}`);
    structureWeapons.set(`${t.model}_${f}`, t.turretSlots.heavy + t.turretSlots.aa);
  }
}
const sceneMeta = (name: string): ModelMeta => ({
  tier: sceneTier(name, largeScene.has(name)),
  targetLength: null,
  weaponCount: structureWeapons.get(name) ?? 0,
  engines: /^(无人机|舰载机|导弹)/.test(name),
});

const specs = new Map<string, ShipType>();
// 舰船模型
const tierHulls=pack.technology?.designs.map(key=>pack.ships[key]).filter(s=>s?.tech && s.tech.tier>1 && ['axe_halberd','yizhou'].includes(s.tech.series))??[];
for (const ship of [...Object.values(pack.ships),...tierHulls]) {
  // 默认外观 + 四套势力外观
  for (const model of new Set([ship.model, ...Object.values(ship.skins ?? {})])) {
    if (!specs.has(model)) specs.set(model, ship);
    if (!addModel(model, join(src, '舰船', `${model}.glb`), shipMeta(ship))) manifest.missing.push(`舰船/${model}.glb`);
    const icon = `icons/ships/${model}.png`;
    if (modelIcon('舰船', model, icon)) manifest.icons[model] = icon;
  }
}

// 原住威胁舰与固定建筑可以复用装配舰体，但各自使用正式外观。
for (const npc of Object.values(pack.npcs)) {
  const name = npc.visual;
  if (!name || manifest.models[name]) continue;
  const dir = npc.kind === 'structure' ? '场景物体' : '舰船';
  const hull = pack.ships[pack.fittings[npc.fitting]?.shipType ?? ''];
  const meta: ModelMeta =
    npc.kind === 'structure' ? { ...sceneMeta(name), weaponCount: hull?.slots.weapon ?? 0 }
    : npc.kind === 'fighter' ? { ...shipMeta(hull), tier: 'minor' }
    : shipMeta(hull);
  if (!addModel(name, join(src, dir, name + '.glb'), meta)) manifest.missing.push(`${dir}/${name}.glb`);
  const icon = `icons/ships/${name}.png`;
  if (modelIcon('舰船', name, icon)) manifest.icons[name] = icon;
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
  if (manifest.models[m]) continue;
  if (!addModel(m, join(src, '场景物体', `${m}.glb`), sceneMeta(m))) manifest.missing.push(`场景物体/${m}.glb`);
}
// 包含客户端按名称取用、没有单独配置行的外观。
for (const name of sceneLengths.keys()) {
  if (!manifest.models[name]) addModel(name, join(src, '场景物体', name + '.glb'), sceneMeta(name));
}
for (const f of existsSync(join(src, '场景物体')) ? readdirSync(join(src, '场景物体')) : []) {
  if (!f.endsWith('.glb')) continue;
  const m = f.slice(0, -4);
  if (manifest.models[m]) continue;
  addModel(m, join(src, '场景物体', f), sceneMeta(m));
}
// 建筑 PNG 图标，图标键 `建筑/<model>_<势力中文名>`
for (const name of buildingIcons) {
  const rel = `icons/buildings/${name}.png`;
  if (modelIcon('建筑', name, rel)) manifest.icons[`建筑/${name}`] = rel;
  else manifest.missing.push(`图标/建筑/${name}.png`);
}
rmSync(join(out, 'textures'), { recursive: true, force: true });
mkdirSync(join(out, 'textures'), { recursive: true });
let texSrcBytes = 0;
let texOutBytes = 0;
for (const t of textures) {
  const from = join(src, '贴图', `${t}.png`);
  if (!existsSync(from)) {
    manifest.missing.push(`贴图/${t}.png`);
    continue;
  }
  assertNotLfsPointer(from);
  texSrcBytes += statSync(from).size;
  if (pipelineOptions.webp) {
    const rel = `textures/${t}.webp`;
    const to = join(out, rel);
    await sharp(from).webp({ quality: 88 }).toFile(to);
    texOutBytes += statSync(to).size;
    manifest.textures[t] = rel;
  } else {
    const rel = `textures/${t}.png`;
    copy(from, rel);
    texOutBytes += statSync(join(out, rel)).size;
    manifest.textures[t] = rel;
  }
}

// 装备 PNG 图标：文件名由构建工具写进 ItemType.icon（“小型速射炮” → `速射炮_小型`，《技术方案》3.10）
const moduleSkins = new Set<string>();
for (const m of Object.values(pack.modules)) {
  const file = pack.items[m.key]?.icon;
  const rel = `icons/modules/${m.key}.png`;
  if (file && modelIcon('装备', file, rel)) manifest.icons[`装备/${m.key}`] = rel;
  for (const faction of FACTIONS) {
    const skin = factionModuleIcon(m, faction);
    if (skin) moduleSkins.add(skin);
  }
}
for (const skin of moduleSkins) {
  const rel = `icons/modules/skins/${skin}.png`;
  if (modelIcon('装备', skin, rel)) manifest.icons[`装备外观/${skin}`] = rel;
  else manifest.missing.push(`图标/装备/${skin}.png`);
}
const tacticalModels = new Set([...moduleSkins, ...Object.values(pack.modules)
  .filter((module) => module.family === 'deployable' && module.icon).map((module) => module.icon!)]);
for (const visual of tacticalModels) {
  if (manifest.models[visual]) continue;
  const meta: ModelMeta = { ...sceneMeta(visual), tier: 'minor' };
  if (!addModel(visual, join(src, '场景物体', `${visual}.glb`), meta) && !addModel(visual, join(src, '舰船', `${visual}.glb`), meta))
    manifest.missing.push(`舰载战术/${visual}.glb`);
}

// 物品 PNG 图标（M2：矿石、矿物、材料、蓝图、货箱；建筑套件取 图标/建筑/ 下的建筑图标），图标键 `物品/<物品 key>`
for (const it of Object.values(pack.items)) {
  if (ITEM_ICON_DIR[it.category] !== '物品' && it.category !== 'structureKit') continue;
  const rel = `icons/items/${it.key}.png`;
  if (it.category === 'structureKit' ? modelIcon('建筑', it.icon, rel) : copy(join(src, '图标', itemIconPath(it) + '.png'), rel)) manifest.icons[`物品/${it.key}`] = rel;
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

// —— 模型流水线 ——
rmSync(join(out, 'models'), { recursive: true, force: true });
mkdirSync(join(out, 'models'), { recursive: true });
const inspect: InspectModel[] = [];
const masters = new Map<string, InspectModel>();
const designs = new Map(
  [...modelJobs.values()].map((job) => [
    job.name,
    job.procedural ? designFor(job, specs.get(job.name)) : undefined,
  ]),
);
// 同一母模只投影一次，总览、装备和物品图标共用对应涂装的渲染结果。
const iconsByDesign = new Map<string, Map<Livery, Set<string>>>();
let renderedIcons = 0;
function iconTarget(model: string, key: string) {
  const file = manifest.icons[key];
  const design = designs.get(model);
  if (!file || !renderedPaths.has(file)) return;
  if (!design) throw new Error(`缺少图标生成器 ${model} / ${key}`);
  const skins = iconsByDesign.get(design.id) ?? new Map<Livery, Set<string>>();
  const targets = skins.get(design.paint) ?? new Set<string>();
  targets.add(join(out, file));
  skins.set(design.paint, targets);
  iconsByDesign.set(design.id, skins);
}
for (const name of modelJobs.keys()) {
  iconTarget(name, name);
  iconTarget(name, '建筑/' + name);
  iconTarget(name, '装备外观/' + name);
}
for (const it of Object.values(pack.items)) {
  if (it.category === 'structureKit' && it.icon) iconTarget(it.icon, '物品/' + it.key);
}
for (const m of Object.values(pack.modules)) {
  if (m.icon) iconTarget(m.icon, '装备/' + m.key);
}
const failures: string[] = [];
let index = 0;
for (const job of modelJobs.values()) {
  index++;
  const design = designs.get(job.name);
  if (job.procedural && !design) throw new Error(`未实现模型 ${job.name}`);
  const key = [job.dir, design?.id ?? job.name, job.targetLength, job.tier, job.weaponCount].join('/');
  const master = masters.get(key);
  if (design) manifest.liveries[job.name] = design.paint;
  if (master) {
    manifest.models[job.name] = master.model;
    manifest.lods[job.name] = master.lods;
    manifest.attachPoints[job.name] = master.attach;
    inspect.push({ ...master, name: job.name, livery: design?.paint, srcBytes: job.srcBytes });
    continue;
  }
  try {
    const yard = design?.make();
    const frame = yard?.document();
    const skins = design && iconsByDesign.get(design.id);
    if (frame && skins) {
      const render = project(frame);
      for (const [paint, targets] of skins) {
        const png = await render(paint);
        for (const target of targets) {
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, png);
        }
        renderedIcons += targets.size;
      }
    }
    const result = yard
      ? await processModel({ ...job, attach: { engines: yard.engines } }, pipelineOptions, frame)
      : await processModel(job, pipelineOptions);
    let stem = 'models/' + job.name;
    if (design) {
      const hash = createHash('sha256');
      for (const bytes of [result.base, ...result.lods]) hash.update(bytes);
      stem = 'models/' + design.id + '-' + hash.digest('hex').slice(0, 12);
    }
    const rel = stem + '.glb';
    manifest.models[job.name] = rel;
    writeFileSync(join(out, rel), result.base);
    const lodRels = result.lods.map((bytes, i) => {
      const lodRel = `${stem}_lod${i + 1}.glb`;
      writeFileSync(join(out, lodRel), bytes);
      return lodRel;
    });
    manifest.lods[job.name] = lodRels;
    manifest.attachPoints[job.name] = result.attach;
    inspect.push({
      name: job.name, dir: job.dir, tier: TIER_LABEL[job.tier], budget: job.budget, targetLength: job.targetLength,
      weaponSlots: job.weaponCount, ...result.stats, attach: result.attach,
      srcBytes: job.srcBytes, outBytes: result.base.byteLength, lodBytes: result.lods.map((l) => l.byteLength),
      model: rel, lods: lodRels, livery: design?.paint,
    });
    masters.set(key, inspect[inspect.length - 1]);
  } catch (e) {
    if (design) throw new Error(`生成 ${job.name} 失败`, { cause: e });
    // 流水线失败的模型原样复制，保证客户端仍能显示
    failures.push(`${job.name}：${(e as Error).message}`);
    copyFileSync(job.src, join(out, manifest.models[job.name]));
  }
  if (index % 25 === 0 || index === modelJobs.size) console.log(`  模型 ${index}/${modelJobs.size}（${((Date.now() - started) / 1000).toFixed(0)} s）`);
}

if (renderedIcons !== renderedPaths.size) throw new Error(`图标生成不完整 ${renderedIcons}/${renderedPaths.size}`);
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 1));

const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
const uniqueModels = [...masters.values()];
const totals = {
  models: inspect.length,
  uniqueModels: uniqueModels.length,
  procedural: Object.keys(manifest.liveries).length,
  renderedIcons,
  trianglesSource: sum(inspect.map((m) => m.trianglesSource)),
  trianglesBase: sum(inspect.map((m) => m.trianglesBase)),
  trianglesLods: [0, 1].map((i) => sum(inspect.map((m) => m.trianglesLods[i] ?? 0))),
  srcBytes: sum(inspect.map((m) => m.srcBytes)),
  outBytes: sum(uniqueModels.map((m) => m.outBytes)),
  lodBytes: [0, 1].map((i) => sum(uniqueModels.map((m) => m.lodBytes[i] ?? 0))),
  ktx2: pipelineOptions.ktx2 && !ktx2FailureReason(),
  ktx2Failure: ktx2FailureReason(),
  meshopt: pipelineOptions.meshopt,
  seconds: Math.round((Date.now() - started) / 100) / 10,
};
writeInspectPage(root, out, { generatedAt: new Date().toISOString(), totals, models: inspect, missing: manifest.missing, failures });

const mb = (b: number) => `${(b / 1048576).toFixed(1)} MB`;
console.log(
  `素材导入完成：模型 ${Object.keys(manifest.models).length}，贴图 ${Object.keys(manifest.textures).length}，图标 ${Object.keys(manifest.icons).length}，用时 ${totals.seconds} s`,
);
console.log(
  `  三角面：原始 ${totals.trianglesSource} → 减面后 ${totals.trianglesBase}（一级低模 ${totals.trianglesLods[0]}，二级低模 ${totals.trianglesLods[1]}）\n` +
    `  程序生成 ${totals.procedural} 个外观，独立模型 ${totals.uniqueModels} 个；主模型 ${mb(totals.outBytes)}，低模 ${mb(totals.lodBytes[0])} + ${mb(totals.lodBytes[1])}\n` +
    `  贴图：${totals.ktx2 ? 'KTX2（KHR_texture_basisu）' : pipelineOptions.ktx2 ? `WebP（KTX2 失败：${totals.ktx2Failure}）` : '未压缩（--no-ktx2）'}；` +
    `几何：${totals.meshopt ? 'Meshopt（EXT_meshopt_compression）' : '未压缩（--no-meshopt）'}\n` +
    `  检查页：client/public/assets/inspect.html（用 npm run dev 后打开 /assets/inspect.html）`,
);
if (failures.length) console.log(`处理失败、已原样复制的模型：\n  ${failures.join('\n  ')}`);
if (manifest.missing.length) console.log(`缺失（将用简单几何体占位）：\n  ${manifest.missing.join('\n  ')}`);
