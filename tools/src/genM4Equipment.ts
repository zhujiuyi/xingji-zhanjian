import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { generatedIcon, generatedModel } from './assets/foundry/inventory';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { FACTION_ZH, type ModDef } from './m4gen/common';
import { buildFits, type FitDef } from './m4gen/fits';
import { implants, materials } from './m4gen/items';
import { allModules } from './m4gen/modules';
import { genericShips, routeShips, type ShipDef } from './m4gen/ships';

/**
 * M4 任务 4（4a 通用舰船、4b 专属舰船、4c 装备与植入体）的配置生成脚本：`npx tsx tools/src/genM4Equipment.ts`。
 * 只用来一次性生成重复结构；生成的 YAML 写进 config/ 后就是权威数据（可手工微调，重新运行会覆盖手工改动）。
 * 之后运行 `npm run gen:recipes` 生成配方。M0～M2 已有的舰船、模块、装配不重写（existing）。
 * 输出：config/moduleType/m4-*.yaml、config/shipType/m4-*.yaml、config/fitting/m4-*.yaml、config/itemType/m4-materials.yaml、
 * config/itemType/implant/implants.yaml、config/names/m4-*.yaml。缺失的模型、图标打印出来（不让构建失败：缺模型的舰船先用替代模型）。
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const cfg = join(root, 'config');
const assets = join(root, '素材');
const log = (s: string): void => console.log(s);

const write = (rel: string, header: string[], body: string): void => {
  const p = join(cfg, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${header.map((h) => `# ${h}`).join('\n')}\n${body}`);
  log(`写入 config/${rel}`);
};
const rowYaml = (note: string, row: object): string => `# ${note}\n${stringify([row], { lineWidth: 0 })}`;
const drop = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0) && !(v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0))) as T;

// —— 模块 ——
const mods = allModules();
const modByKey: Record<string, ModDef> = Object.fromEntries(mods.map((m) => [m.key, m]));
const missingIcons: string[] = [];
function modRow(m: ModDef): object {
  if (!generatedIcon('装备', m.icon) && !existsSync(join(assets, '图标/装备', `${m.icon}.png`))) missingIcons.push(`装备/${m.icon}.png（${m.key} ${m.name}）`);
  const modifiers = [...(m.modifiers ?? []), ...(m.side ?? [])];
  return drop({
    key: m.key,
    family: m.family,
    size: m.size,
    slotType: m.slotType,
    grade: m.grade,
    upgradeOf: m.upgradeOf,
    ...(m.noRecipe ? { basePrice: m.price } : { targetPrice: m.price }),
    cpu: m.cpu,
    power: m.power,
    cycleTime: m.cycleTime,
    energyCost: m.energyCost,
    damage: m.damage,
    optimal: m.optimal,
    falloff: m.falloff,
    tracking: m.tracking,
    weaponSig: m.weaponSig,
    missile: m.missile,
    modifiers,
    harvest: m.harvest,
    limitGroup: m.limitGroup,
    requiredSkills: m.requiredSkills,
    faction: m.faction,
    route: m.route,
    rankRequired: m.rankRequired,
    sect: m.sect,
    requiresRole: m.requiresRole,
    forbidRole: m.forbidRole,
    bay: m.bay,
    volume: m.volume,
    rigCost: m.rigCost,
    mechanics: m.mechanics,
    params: m.params,
    icon: m.icon,
  });
}
const MODULE_FILES: [string, string, (m: ModDef) => boolean][] = [
  ['m4-01-weapons.yaml', '武器：炮塔、导弹、旗舰鱼雷、攻城主炮、超级主炮（5.4、5.5）', (m) => ['turret', 'missile', 'superweapon'].includes(m.family) && !m.route && m.grade !== 'faction' && m.grade !== 'anc'],
  ['m4-02-drones.yaml', '无人机、舰载机（舱位物品，5.6）', (m) => m.family === 'drone' || m.family === 'fighter'],
  ['m4-03-defense.yaml', '防御：护盾扩展器、装甲板、结构加固、抗性涂层、护盾回充器、装甲修复器、自适应抗性增幅器、损管单元', (m) => ['shieldExtender', 'armorPlate', 'hullReinforcer', 'resistCoating', 'shieldBooster', 'armorRepairer', 'adaptiveHardener', 'damageControl'].includes(m.family) && !m.route && m.grade !== 'faction' && m.grade !== 'anc'],
  ['m4-04-propulsion.yaml', '推进：推进加力器、高能冲刺器、惯性稳定器', (m) => ['afterburner', 'microwarpdrive', 'inertialStabilizer'].includes(m.family) && m.grade !== 'faction'],
  ['m4-05-electronic.yaml', '电子战、电子支援（5.9）', (m) => ['ecm', 'energyNeutralizer', 'energyVampire', 'sensorDampener', 'trackingDisruptor', 'targetPainter', 'webifier', 'warpScrambler', 'warpDisruptor', 'interdictionField', 'sensorBooster', 'trackingComputer', 'eccm', 'warpStabilizer'].includes(m.family) && m.grade !== 'faction'],
  ['m4-06-engineering.yaml', '工程：远程维修、能量注入器、指挥链路、隐身装置、探测脉冲、牵引光束、打捞器、跳跃引擎、跳跃信标、伤害增幅（5.10、5.12）', (m) => ['remoteShield', 'remoteArmor', 'remoteHull', 'remoteEnergy', 'capBooster', 'commandLink', 'cloak', 'scanPulse', 'tractorBeam', 'salvager', 'jumpDrive', 'jumpBeacon', 'damageAmp'].includes(m.family) && m.grade !== 'faction'],
  ['m4-07-harvest-scan.yaml', '采集与扫描：采矿器（改进、先进）、深层采矿器、采冰器、采气器、采矿强化器、探针发射器、舰载 / 货舱 / 舰船扫描器、破译模块、遗迹勘测模块', (m) => ['miner', 'miningUpgrade', 'probeLauncher', 'onboardScanner', 'cargoScanner', 'shipScanner', 'hackingModule', 'relicAnalyzer'].includes(m.family) && m.grade !== 'faction'],
  ['m4-08-rigs.yaml', '改装件：装甲、护盾、武器、机动、电子、工程六类各 3 种 × 小中大（3.3；装上后拆下即销毁）', (m) => m.family === 'rig'],
  ['m4-09-route.yaml', '路线专属装备（《舰船与装备清单》3.3）：只限本势力效忠者；rankRequired = 随哪一级专属舰蓝图发放', (m) => !!m.route],
  ['m4-10-faction-ancient.yaml', '派系装备变体（3.5，势力商店出售，不制造）与远古科技型（3.7）', (m) => m.grade === 'faction' || m.grade === 'anc'],
];
const assigned = new Set<string>();
for (const [file, title, pred] of MODULE_FILES) {
  const list = mods.filter((m) => !m.existing && !assigned.has(m.key) && pred(m));
  for (const m of list) assigned.add(m.key);
  const body = list.map((m) => rowYaml(`${m.name}${m.note ? `：${m.note}` : ''}`, modRow(m))).join('\n');
  write(`moduleType/${file}`, [`M4 任务 4c 由 tools/src/genM4Equipment.ts 生成，此后为权威数据（重新生成会覆盖手工改动）。`, title, '数值暂定：《舰船装配与战斗设计》3.2、3.5、3.7、5.4～5.12；目标价《技能与配方全表》2.3。', 'mechanics = 模拟里还没实现的机制（任务 4d），界面标“后续版本”。', ''], body);
}
const leftover = mods.filter((m) => !m.existing && !assigned.has(m.key));
if (leftover.length) throw new Error(`没有分到文件的模块：${leftover.map((m) => m.key).join(', ')}`);

// —— 舰船 ——
const generic = genericShips();
const route = routeShips();
const ships = [...generic, ...route];
const missingModels: string[] = [];
const MODEL_FALLBACK: Record<string, string> = {};
function modelOf(s: ShipDef, faction?: string): string {
  const want = s.generic ? `${s.modelBase}_${faction ?? '玄穹'}` : s.modelBase;
  if (generatedModel('舰船', want) || existsSync(join(assets, '舰船', `${want}.glb`))) return want;
  missingModels.push(`舰船/${want}.glb（${s.key} ${s.name}）`);
  return MODEL_FALLBACK[s.class] ?? want;
}
function shipIcon(model: string, s: ShipDef): void {
  if (!generatedIcon('舰船', model) && !existsSync(join(assets, '图标/舰船', `${model}.png`))) missingIcons.push(`舰船/${model}.png（${s.key} ${s.name}）`);
}
function shipRow(s: ShipDef): object {
  const model = modelOf(s);
  shipIcon(model, s);
  const skins = s.generic ? Object.fromEntries(Object.entries(FACTION_ZH).map(([f, zh]) => [f, modelOf(s, zh)])) : undefined;
  const a = s.attributes;
  // bonuses 是必填字段（空数组也要写）
  const row = drop({
    key: s.key,
    class: s.class,
    grade: s.grade,
    upgradeOf: s.upgradeOf,
    slots: { weapon: s.slots[0], active: s.slots[1], passive: s.slots[2], rig: s.rig },
    attributes: drop({ ...a }),
    bonuses: s.bonuses,
    model,
    lengthM: s.lengthM,
    ...(s.noRecipe ? { basePrice: s.price } : { targetPrice: s.price }),
    bound: s.bound,
    skins,
    holds: s.holds,
    harvestOnly: s.harvestOnly,
    requiredSkills: s.requiredSkills,
    faction: s.faction,
    route: s.route,
    rankRequired: s.rankRequired,
    roles: s.roles,
    moduleSizes: s.moduleSizes,
    npcOnly: s.npcOnly,
    weaponDamageType: s.weaponDamageType,
    mechanics: s.mechanics,
    params: s.params,
  });
  return { ...row, bonuses: s.bonuses };
}
const shipNote = (s: ShipDef): string => `${s.name}${s.note ? `：${s.note}` : ''}`;
const SHIP_FILES: [string, string, (s: ShipDef) => boolean][] = [
  ['m4-generic.yaml', '通用战舰（《舰船与装备清单》1.1）：先进型职能变体、战巡、战列、旗舰级、超级旗舰；4 套势力外观（skins）', (s) => s.generic && ['frigate', 'destroyer', 'cruiser', 'battlecruiser', 'battleship', 'carrier', 'dreadnought', 'supercarrier', 'titan'].includes(s.class) && !s.harvestOnly],
  ['m4-civil.yaml', '民用舰（1.2）与逃生舱：采气、打捞、重型采矿、采冰、运输、货舰、跳跃货舰、矿业母舰', (s) => s.generic],
  ['m4-route-xuanqiong.yaml', '玄穹专属舰：铁壁 tiebi、营垒 yinglei（2.1）', (s) => s.faction === 'xuanqiong'],
  ['m4-route-yaoguang.yaml', '曜光专属舰：辉盾 huidun、相位 xiangwei（2.2、2.5 慈光）', (s) => s.faction === 'yaoguang'],
  ['m4-route-oseria.yaml', '奥瑟里亚专属舰：活体 huoti、虫群 chongqun（2.3、2.5 索薇娜）', (s) => s.faction === 'oseria'],
  ['m4-route-nomos.yaml', '诺摩斯专属舰：潜网 qianwang、智械 zhixie、无人舰 NA-U1 / NA-U2（2.4、2.5 夜幕）', (s) => s.faction === 'nomos'],
];
const shipAssigned = new Set<string>();
for (const [file, title, pred] of SHIP_FILES) {
  const list = ships.filter((s) => !s.existing && !shipAssigned.has(s.key) && pred(s));
  for (const s of list) shipAssigned.add(s.key);
  write(
    `shipType/${file}`,
    [
      'M4 任务 4a / 4b 由 tools/src/genM4Equipment.ts 生成，此后为权威数据（重新生成会覆盖手工改动）。',
      title,
      '属性取《舰船装配与战斗设计》1.3 表 A、B 区间（暂定）；舰体加成 perLevel = 对应舰级驾驶技能每级；不带 perLevel 的是固有加成。',
      '专属舰：faction / route / rankRequired（发放蓝图的爵位级，势力 2.3）；同级战力约 +15%（三层血量 ×1.15、CPU 和能源 ×1.1，再叠路线修正）。',
      'mechanics = 模拟里还没实现的机制（任务 4d），界面标“后续版本”；params 为机制参数。',
      '',
    ],
    list.map((s) => rowYaml(shipNote(s), shipRow(s))).join('\n'),
  );
}
const shipLeft = ships.filter((s) => !s.existing && !shipAssigned.has(s.key));
if (shipLeft.length) throw new Error(`没有分到文件的舰船：${shipLeft.map((s) => s.key).join(', ')}`);

// —— 标准装配 ——
const existingFitShips = new Set<string>();
for (const f of ['m0.yaml', 'm1.yaml']) {
  const rows = parse(readFileSync(join(cfg, 'fitting', f), 'utf8')) as { shipType: string }[];
  for (const r of rows) existingFitShips.add(r.shipType);
}
log('标准装配（超出 CPU / 能源时自动去掉的模块）：');
const fitModules: Record<string, ModDef> = { ...modByKey };
const fits = buildFits(ships, fitModules, existingFitShips, log);
const fitRow = (f: FitDef): object => ({ ...drop({ key: f.key, shipType: f.shipType }), modules: f.modules, ...drop({ rigs: f.rigs, bays: f.bays }) });
write(
  'fitting/m4-generic.yaml',
  ['M4 任务 4 标准装配（通用舰），由 tools/src/genM4Equipment.ts 生成。模块顺序 = 武器槽、主动槽、被动槽；rigs = 改装件；bays = 舱位物品（无人机、舰载机、部署件、无人舰）。', ''],
  fits.filter((f) => ships.find((s) => s.key === f.shipType)?.generic).map((f) => rowYaml(f.name, fitRow(f))).join('\n'),
);
write(
  'fitting/m4-route.yaml',
  ['M4 任务 4 标准装配（专属舰、无人舰），由 tools/src/genM4Equipment.ts 生成。规则同 m4-generic.yaml。', ''],
  fits.filter((f) => !ships.find((s) => s.key === f.shipType)?.generic).map((f) => rowYaml(f.name, fitRow(f))).join('\n'),
);

// —— 原料、植入体 ——
const mats = materials();
for (const m of mats) if (!existsSync(join(assets, '图标/物品', `${m.icon ?? m.name}.png`))) missingIcons.push(`物品/${m.icon ?? m.name}.png（${m.key}）`);
write(
  'itemType/m4-materials.yaml',
  ['M4 任务 4 新增原料：配方要用的行星中级 / 高级品、反应中间材料、先进材料、打捞物、势力特产加工品、消耗品（《经济与产业设计》1.6～1.9、3.3）。', 'NPC 不经营（npcMarket 未列）；来源见各行注释。', ''],
  mats.map((m) => rowYaml(`${m.name}：${m.note}`, drop({ key: m.key, category: 'material', volume: m.volume, basePrice: m.basePrice, icon: m.icon }))).join('\n'),
);
const imps = implants();
for (const i of imps) if (!existsSync(join(assets, '图标/物品', `${i.icon}.png`))) missingIcons.push(`物品/${i.icon}.png（${i.key}）`);
write(
  'itemType/implant/implants.yaml',
  [
    'M4 任务 4c 植入体（物品分类 implant；《舰船与装备清单》第 4 章、《成长、探索与 PvE 设计》2.1～2.3），由 tools/src/genM4Equipment.ts 生成。',
    '本阶段只实现学识类效果（training.speed）和死亡丢失规则（lostOnDeath、dropChance、bound）；其余效果照实写，后续接入。',
    'neuralLevel = 需要「神经适配」等级（基础 1、精制 3、卓越 5）；faction = 只限该势力效忠者安装；不在 itemType 根目录，构建工具单独读取。',
    '',
  ],
  imps.map((i) => rowYaml(`${i.name}${i.note ? `：${i.note}` : ''}`, drop({ ...i, name: undefined, note: undefined }))).join('\n'),
);

// —— 中文名 ——
const nameFile = (rel: string, title: string, entries: [string, string][]): void => {
  write(rel, [title, ''], entries.map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n') + '\n');
};
nameFile('names/m4-ships.yaml', 'M4 任务 4 舰船与标准装配的中文名（由 tools/src/genM4Equipment.ts 生成）', [...ships.filter((s) => !s.existing).map((s) => [s.key, s.name] as [string, string]), ...fits.map((f) => [f.key, f.name] as [string, string])]);
nameFile('names/m4-modules.yaml', 'M4 任务 4 装备中文名（由 tools/src/genM4Equipment.ts 生成）', mods.filter((m) => !m.existing).map((m) => [m.key, m.name]));
nameFile('names/m4-items.yaml', 'M4 任务 4 原料、植入体中文名（由 tools/src/genM4Equipment.ts 生成）', [...mats.map((m) => [m.key, m.name] as [string, string]), ...imps.map((i) => [i.key, i.name] as [string, string])]);

// —— 汇总 ——
log(`模块 ${mods.filter((m) => !m.existing).length}（另有已存在 ${mods.filter((m) => m.existing).length}），舰船 ${ships.filter((s) => !s.existing).length}（通用 ${generic.length}，专属 ${route.length}），装配 ${fits.length}，原料 ${mats.length}，植入体 ${imps.length}`);
log(`缺失模型 ${missingModels.length}：`);
for (const m of [...new Set(missingModels)]) log(`  ${m}`);
log(`缺失图标 ${missingIcons.length}：`);
for (const m of [...new Set(missingIcons)]) log(`  ${m}`);
