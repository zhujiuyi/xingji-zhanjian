import { FACTION_NAME, type ConfigPack, type FactionKey, type ItemCategory, type ItemType, type ModuleType } from './types';
import packJson from '../../generated/configPack.json';
import { installTechCatalogue } from '../tech/catalogue';

let active:ConfigPack|undefined;

/** 配置数据包（由 `npm run build:config` 从 config/ 生成）。客户端和服务器共用同一份。 */
export function loadConfigPack(): ConfigPack {
  return active ??= installTechCatalogue(packJson as unknown as ConfigPack);
}

/**
 * 物品图标所在的 `素材/图标/` 子目录（M2）：舰船按模型名放在「舰船」，模块按装备图标名放在「装备」，
 * 其余（矿石、矿物、材料、蓝图、货箱，M4 的技能书、植入体，M5 的行星产品、建筑套件）放在「物品」。`ItemType.icon` 是该目录下不含扩展名的文件名。
 */
export const ITEM_ICON_DIR: Record<ItemCategory, string> = {
  ship: '舰船',
  module: '装备',
  ore: '物品',
  mineral: '物品',
  material: '物品',
  blueprint: '物品',
  crate: '物品',
  skillbook: '物品',
  implant: '物品',
  planetary: '物品',
  structureKit: '建筑', // 套件用建筑图标（素材/图标/建筑/<模型>_<势力中文名>.png）
};

/** 物品图标相对 `素材/图标/` 的路径（不含扩展名），例如 `物品/灰岩`、`舰船/掘蚁_玄穹`。 */
export const itemIconPath = (item: Pick<ItemType, 'category' | 'icon'>): string => `${ITEM_ICON_DIR[item.category]}/${item.icon}`;

/** 无人机和舰载机各科技等级共用对应类别的四套势力外观。 */
export function factionModuleIcon(module: ModuleType, skin?: string | null): string | null {
  if (!skin || !Object.hasOwn(FACTION_NAME, skin) || !module.icon || (module.bay !== 'drone' && module.bay !== 'hangar')) return null;
  const prefix = module.icon.slice(0, module.icon.lastIndexOf('_') + 1);
  return prefix && module.icon === prefix + FACTION_NAME.xuanqiong ? prefix + FACTION_NAME[skin as FactionKey] : null;
}

/** 小行星贴图名（`素材/贴图/<名>.png`）：矿种_<矿石中文名>。 */
export const oreTextureName = (pack: Pick<ConfigPack, 'names'>, oreKey: string): string => `矿种_${pack.names[oreKey] ?? oreKey}`;
