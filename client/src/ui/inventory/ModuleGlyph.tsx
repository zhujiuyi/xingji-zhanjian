import { useId, type ReactNode } from 'react';
import type { ModuleType } from '@xj/shared/config/types';

/**
 * 舰船装备模块高辨识度双色剪影图标系统（36×36 视觉网格）。
 * 按真实战斗/工程职能细分为 40+ 独立图标与 6 大功能色盘，
 * 采用“专属辐射底色 + 实心/半实心色块 + 高对比度纯白核心特征符”，
 * 确保在太空 HUD 小圆槽、装配窗、仓库与市场中一眼即可区分。
 */

export interface ModuleSymbolSpec {
  id: string;
  /** 主色调（亮色描边与发光） */
  tint: string;
  /** 辐射底盘暗色（让不同职能一眼靠色块区分） */
  bg: string;
  /** 可选对比强调色（用于 +、»、▲、弹头等关键识别符） */
  accent?: string;
}

type ModuleLike = Pick<ModuleType, 'family'> & Partial<Pick<ModuleType, 'damage' | 'harvest' | 'key' | 'modifiers'>>;

/** 根据模块家族、伤害属性、采集介质等特征解析最精准的图标标识与配色 */
export function symbolFor(modOrFamily: ModuleLike | string): ModuleSymbolSpec {
  const family = typeof modOrFamily === 'string' ? modOrFamily : modOrFamily.family;
  const dmg = typeof modOrFamily === 'string' ? undefined : modOrFamily.damage;
  const harvest = typeof modOrFamily === 'string' ? undefined : modOrFamily.harvest;
  const key = typeof modOrFamily === 'string' ? '' : (modOrFamily.key ?? '');

  // —— 1. 武器类（按伤害属性与武器形态区分）——
  if (family === 'turret') {
    if (dmg) {
      if (dmg.therm > dmg.kin && dmg.therm >= dmg.exp && dmg.therm >= dmg.cor) {
        return { id: 'laser', tint: '#54e6ff', bg: '#0c2f42', accent: '#e8fcff' };
      }
      if (dmg.cor > dmg.kin && dmg.cor >= dmg.therm && dmg.cor >= dmg.exp) {
        return { id: 'acidCannon', tint: '#84ef58', bg: '#153314', accent: '#e6ffd6' };
      }
      if (dmg.exp > dmg.kin && dmg.exp >= dmg.therm && dmg.exp >= dmg.cor) {
        return { id: 'artillery', tint: '#ff8547', bg: '#3d1c0c', accent: '#ffe7cc' };
      }
    }
    return { id: 'kineticGun', tint: '#ffbe52', bg: '#38250a', accent: '#fff1d1' };
  }
  if (family === 'missile') return { id: 'missile', tint: '#ff5e57', bg: '#3d1216', accent: '#ffd9cc' };
  if (family === 'superweapon') return { id: 'superweapon', tint: '#ffe36e', bg: '#422c08', accent: '#ffffff' };

  // —— 2. 采集与打捞类 ——
  if (family === 'miner') {
    if (harvest?.kind === 'ice') return { id: 'iceMiner', tint: '#78e8ff', bg: '#0d3145', accent: '#ffffff' };
    if (harvest?.kind === 'gas') return { id: 'gasHarvester', tint: '#c58cff', bg: '#2b1642', accent: '#f3e5ff' };
    return { id: 'oreMiner', tint: '#3ce8b0', bg: '#0c3329', accent: '#d8fff0' };
  }
  if (family === 'miningUpgrade') return { id: 'miningAmp', tint: '#4ce89f', bg: '#0e3322', accent: '#ffffff' };
  if (family === 'salvager') return { id: 'salvager', tint: '#f7bc45', bg: '#382609', accent: '#fff2cc' };
  if (family === 'tractorBeam') return { id: 'tractor', tint: '#66e6ff', bg: '#0c2f3d', accent: '#e8fcff' };

  // —— 3. 推进与机动类 ——
  if (family === 'afterburner') return { id: 'afterburner', tint: '#38e8a8', bg: '#0a3326', accent: '#e0fff4' };
  if (family === 'microwarpdrive') return { id: 'mwd', tint: '#3dc9ff', bg: '#0a2b45', accent: '#ffffff' };
  if (family === 'inertialStabilizer') return { id: 'inertia', tint: '#7cecd8', bg: '#0e3030', accent: '#e6fffb' };
  if (family === 'jumpDrive' || family === 'jumpBeacon') return { id: 'jumpDrive', tint: '#85b6ff', bg: '#13244a', accent: '#ffffff' };

  // —— 4. 护盾防御类 ——
  if (family === 'shieldExtender') return { id: 'shieldExtender', tint: '#47bfff', bg: '#0b2944', accent: '#cceeff' };
  if (family === 'shieldBooster') return { id: 'shieldBooster', tint: '#32e5ff', bg: '#093044', accent: '#ffffff' };
  if (family === 'remoteShield') return { id: 'remoteShield', tint: '#66eeff', bg: '#0a3242', accent: '#ffffff' };
  if (family === 'shieldOvercharger') return { id: 'shieldOvercharger', tint: '#54d8ff', bg: '#0d2c4a', accent: '#fff08a' };
  if (family === 'adaptiveHardener') return { id: 'hardener', tint: '#7da2ff', bg: '#16244a', accent: '#dce8ff' };
  if (family === 'resistCoating') {
    const isArmor = key.includes('armor') || key.includes('membrane') || key.includes('coating');
    return isArmor
      ? { id: 'armorResist', tint: '#eba844', bg: '#36230a', accent: '#fff0cc' }
      : { id: 'hardener', tint: '#7da2ff', bg: '#16244a', accent: '#dce8ff' };
  }

  // —— 5. 装甲与结构防御类 ——
  if (family === 'armorPlate') return { id: 'armorPlate', tint: '#f2b342', bg: '#38250a', accent: '#ffe9bd' };
  if (family === 'armorRepairer') return { id: 'armorRepairer', tint: '#ffba38', bg: '#3d2608', accent: '#ffffff' };
  if (family === 'remoteArmor') return { id: 'remoteArmor', tint: '#ffd25c', bg: '#3b2809', accent: '#ffffff' };
  if (family === 'damageControl') return { id: 'damageControl', tint: '#3be68e', bg: '#0b3320', accent: '#ffffff' };
  if (family === 'hullReinforcer') return { id: 'hullPlate', tint: '#cfdce8', bg: '#1f2b38', accent: '#ffffff' };
  if (family === 'remoteHull') return { id: 'remoteHull', tint: '#a6e8c8', bg: '#143028', accent: '#ffffff' };
  if (family === 'anchorBrace') return { id: 'anchor', tint: '#ef9543', bg: '#3b200a', accent: '#ffe8cc' };

  // —— 6. 电容与伤害增幅类 ——
  if (family === 'capBooster') return { id: 'capBooster', tint: '#ffe04a', bg: '#3a2e08', accent: '#ffffff' };
  if (family === 'remoteEnergy') return { id: 'remoteEnergy', tint: '#ffd64d', bg: '#382c08', accent: '#ffffff' };
  if (family === 'energyNeutralizer') return { id: 'neut', tint: '#ff6699', bg: '#3d1022', accent: '#ffe0eb' };
  if (family === 'energyVampire') return { id: 'nos', tint: '#d975ff', bg: '#2e1240', accent: '#f5e0ff' };
  if (family === 'damageAmp') return { id: 'damageAmp', tint: '#ff8a47', bg: '#3d1d0c', accent: '#ffffff' };

  // —— 7. 电子战与抓捕控场类 ——
  if (family === 'webifier') return { id: 'web', tint: '#ff66c4', bg: '#3d102e', accent: '#ffe0f4' };
  if (family === 'warpScrambler') return { id: 'scram', tint: '#ff4d6d', bg: '#400e1b', accent: '#ffffff' };
  if (family === 'warpDisruptor') return { id: 'point', tint: '#ff6987', bg: '#3d1120', accent: '#ffe3ea' };
  if (family === 'interdictionField') return { id: 'bubble', tint: '#b87aff', bg: '#271342', accent: '#f0e0ff' };
  if (family === 'ecm') return { id: 'ecm', tint: '#cc82ff', bg: '#2b1442', accent: '#ffffff' };
  if (family === 'targetPainter') return { id: 'painter', tint: '#ff5c8a', bg: '#3d1122', accent: '#ffffff' };
  if (family === 'sensorDampener' || family === 'trackingDisruptor') return { id: 'ewarDebuff', tint: '#ec7eb8', bg: '#38132a', accent: '#ffe6f3' };
  if (family === 'sensorBooster' || family === 'trackingComputer' || family === 'eccm') return { id: 'sensorBoost', tint: '#4fd8ff', bg: '#0c2c42', accent: '#ffffff' };
  if (family === 'warpStabilizer') return { id: 'warpStab', tint: '#5ee8c4', bg: '#0c3029', accent: '#e6fff8' };

  // —— 8. 隐身、探索、指挥、路线特技与改装件 ——
  if (family === 'cloak' || family === 'coherentCloak') return { id: 'cloak', tint: '#92aaff', bg: '#182148', accent: '#e6ecff' };
  if (family === 'phaseBlink' || family === 'phaseEvade') return { id: 'phase', tint: '#7ce8ff', bg: '#142b47', accent: '#ffffff' };
  if (family === 'probeLauncher' || family === 'onboardScanner' || family === 'scanPulse' || family === 'cargoScanner' || family === 'shipScanner') {
    return { id: 'scanner', tint: '#4de8ff', bg: '#0b2d40', accent: '#e6fcff' };
  }
  if (family === 'hackingModule') return { id: 'hacking', tint: '#6ae8b5', bg: '#0e3026', accent: '#ffffff' };
  if (family === 'relicAnalyzer') return { id: 'relic', tint: '#f5c264', bg: '#38270a', accent: '#fff4d6' };
  if (family === 'commandLink') return { id: 'command', tint: '#ffd257', bg: '#3b2b0a', accent: '#ffffff' };
  if (family === 'devourer' || family === 'resonanceGland') return { id: 'bio', tint: '#84ed5a', bg: '#163312', accent: '#e8ffd9' };
  if (family === 'intrusionLink') return { id: 'intrusion', tint: '#6bc8ff', bg: '#102845', accent: '#ffffff' };
  if (family === 'rig') return { id: 'rig', tint: '#9dc6e0', bg: '#1b2b3b', accent: '#e6f4ff' };

  return { id: 'circuit', tint: '#95bdd8', bg: '#182838', accent: '#e6f4ff' };
}

/** 渲染高辨识度双层矢量图形（36×36） */
function renderShape(id: string, tint: string, accent: string): ReactNode {
  switch (id) {
    // 实弹/动能双管炮
    case 'kineticGun':
      return (
        <>
          <path d="M6 26L14 18L20 24L12 31Z" fill={tint} fillOpacity="0.45" stroke={tint} strokeWidth="2" />
          <path d="M13 17L25 5L29 9L17 21Z" fill={tint} fillOpacity="0.82" stroke={tint} strokeWidth="1.6" />
          <path d="M19 23L29 13L32 16L22 26Z" fill={tint} fillOpacity="0.58" stroke={tint} strokeWidth="1.6" />
          <circle cx="12" cy="24" r="2.6" fill={accent} />
        </>
      );
    // 激光/热能炮：聚能棱镜 + 高亮直光束
    case 'laser':
      return (
        <>
          <path d="M6 27L13 16L20 23L9 30Z" fill={tint} fillOpacity="0.48" stroke={tint} strokeWidth="1.8" />
          <path d="M16 19L31 5" stroke={tint} strokeWidth="4.4" strokeOpacity="0.45" />
          <path d="M16 19L31 5" stroke={accent} strokeWidth="2.1" />
          <circle cx="29" cy="7" r="3" fill={accent} />
          <path d="M24 4V9M27 11H32" stroke={tint} strokeWidth="1.6" />
        </>
      );
    // 爆炸重炮：粗炮口 + 爆炸星芒
    case 'artillery':
      return (
        <>
          <path d="M6 25L18 13L23 18L11 30Z" fill={tint} fillOpacity="0.6" stroke={tint} strokeWidth="2" />
          <path d="M24 5L26 10L31 9L27 13L31 17L25 16L23 21L21 15L16 14L21 11Z" fill={accent} stroke={tint} strokeWidth="1.2" />
        </>
      );
    // 腐蚀炮：腐蚀液滴 + 发射管
    case 'acidCannon':
      return (
        <>
          <path d="M6 26L15 17L20 22L11 31Z" fill={tint} fillOpacity="0.55" stroke={tint} strokeWidth="2" />
          <path d="M26 5C26 5 32 12 32 16A6 6 0 1 1 20 16C20 12 26 5 26 5Z" fill={tint} fillOpacity="0.72" stroke={accent} strokeWidth="1.6" />
          <circle cx="24.5" cy="15" r="1.6" fill={accent} />
        </>
      );
    // 导弹发射器：醒目斜向火箭弹 + 尾焰
    case 'missile':
      return (
        <>
          <path d="M29 7C24 7 18 10 13 15L21 23C26 18 29 12 29 7Z" fill={tint} fillOpacity="0.88" stroke={accent} strokeWidth="1.5" />
          <path d="M13 15L7 16L10 21Z M21 23L20 29L15 26Z" fill={tint} />
          <path d="M11 25L5 31M14 27L9 32M9 22L4 27" stroke={accent} strokeWidth="2" />
          <circle cx="21" cy="15" r="2.2" fill={accent} />
        </>
      );
    // 超级主炮：十字战略核光
    case 'superweapon':
      return (
        <>
          <circle cx="18" cy="18" r="11" fill={tint} fillOpacity="0.28" stroke={tint} strokeWidth="1.8" />
          <path d="M18 3L21 15L33 18L21 21L18 33L15 21L3 18L15 15Z" fill={accent} stroke={tint} strokeWidth="1.3" />
        </>
      );
    // 矿石采矿器：发光晶石 + 采矿光束
    case 'oreMiner':
      return (
        <>
          <path d="M7 21L12 12L21 11L27 19L23 29L12 29Z" fill={tint} fillOpacity="0.52" stroke={tint} strokeWidth="2" />
          <path d="M12 12L17 20L27 19 M17 20L12 29" stroke={accent} strokeWidth="1.3" strokeOpacity="0.8" />
          <path d="M31 5L19 17" stroke={accent} strokeWidth="2.4" />
          <circle cx="19" cy="17" r="2.5" fill={accent} />
        </>
      );
    // 冰矿采集器：六角雪花冰晶
    case 'iceMiner':
      return (
        <>
          <path d="M18 4V32M6 11L30 25M30 11L6 25" stroke={tint} strokeWidth="2.4" />
          <path d="M18 9L14 6M18 9L22 6M18 27L14 30M18 27L22 30" stroke={accent} strokeWidth="1.7" />
          <polygon points="18,12 23,15 23,21 18,24 13,21 13,15" fill={tint} fillOpacity="0.55" stroke={accent} strokeWidth="1.4" />
        </>
      );
    // 气体采集器：星云漩涡吸口
    case 'gasHarvester':
      return (
        <>
          <path d="M10 25A5 5 0 0 1 10 15A7 7 0 0 1 24 13A5.5 5.5 0 0 1 26 24Z" fill={tint} fillOpacity="0.48" stroke={tint} strokeWidth="2" />
          <path d="M13 20C15 17 21 17 23 20C21 23 15 23 13 20Z" fill={accent} fillOpacity="0.7" />
          <path d="M18 26V32M14 29L18 33L22 29" stroke={accent} strokeWidth="2" />
        </>
      );
    // 采矿增效：矿晶 + 向上箭头
    case 'miningAmp':
      return (
        <>
          <polygon points="14,13 21,17 19,27 10,27 8,18" fill={tint} fillOpacity="0.5" stroke={tint} strokeWidth="1.8" />
          <path d="M26 28V9M21 14L26 8L31 14" stroke={accent} strokeWidth="2.6" />
        </>
      );
    // 打捞器：三爪机械打捞钳
    case 'salvager':
      return (
        <>
          <path d="M18 5V15" stroke={tint} strokeWidth="3" />
          <path d="M18 14L8 21L10 30M18 14L28 21L26 30M18 15V28" stroke={tint} strokeWidth="2.4" />
          <circle cx="18" cy="14" r="3" fill={accent} />
        </>
      );
    // 牵引光束：喇叭波束 + 拉回箭头
    case 'tractor':
      return (
        <>
          <path d="M7 10L29 6V30L7 26Z" fill={tint} fillOpacity="0.28" stroke={tint} strokeWidth="1.8" />
          <path d="M26 18H11M16 13L10 18L16 23" stroke={accent} strokeWidth="2.6" />
        </>
      );
    // 加力燃烧器 AB：清晰实心单推进火焰箭头
    case 'afterburner':
      return (
        <>
          <path d="M10 8L28 18L10 28L14 18Z" fill={tint} fillOpacity="0.82" stroke={accent} strokeWidth="1.7" />
          <path d="M5 13H10M4 18H10M5 23H10" stroke={accent} strokeWidth="2.2" />
        </>
      );
    // 微型跃迁推进器 MWD：双倍速双箭头 »
    case 'mwd':
      return (
        <>
          <path d="M6 9L17 18L6 27L10 18Z" fill={tint} fillOpacity="0.58" stroke={tint} strokeWidth="1.7" />
          <path d="M17 8L30 18L17 28L21 18Z" fill={tint} fillOpacity="0.9" stroke={accent} strokeWidth="1.8" />
        </>
      );
    // 惯性稳定器：敏捷转向双翼弧
    case 'inertia':
      return (
        <>
          <path d="M7 25C7 14 14 9 27 9" stroke={tint} strokeWidth="3" />
          <path d="M22 5L29 9L22 14" fill="none" stroke={accent} strokeWidth="2.4" />
          <path d="M29 19C26 26 20 29 11 29" stroke={tint} strokeWidth="2.2" strokeOpacity="0.7" />
        </>
      );
    // 跳跃引擎/信标：虫洞十字星门
    case 'jumpDrive':
      return (
        <>
          <circle cx="18" cy="18" r="10" fill={tint} fillOpacity="0.3" stroke={tint} strokeWidth="2" />
          <path d="M18 4V32M4 18H32" stroke={accent} strokeWidth="2.2" />
          <circle cx="18" cy="18" r="3.5" fill={accent} />
        </>
      );
    // 护盾扩容：厚实立体蓝盾
    case 'shieldExtender':
      return (
        <>
          <path d="M18 4L30 9V18C30 25.5 24.5 30 18 33C11.5 30 6 25.5 6 18V9Z" fill={tint} fillOpacity="0.46" stroke={tint} strokeWidth="2.2" />
          <path d="M18 9L25 12V18C25 22.8 21.8 26 18 28C14.2 26 11 22.8 11 18V12Z" fill={accent} fillOpacity="0.32" stroke={accent} strokeWidth="1.3" />
        </>
      );
    // 护盾回充：蓝盾 + 醒目发光白色大十字 +
    case 'shieldBooster':
      return (
        <>
          <path d="M18 4L30 9V18C30 25.5 24.5 30 18 33C11.5 30 6 25.5 6 18V9Z" fill={tint} fillOpacity="0.42" stroke={tint} strokeWidth="2.1" />
          <path d="M18 11V25M11 18H25" stroke={accent} strokeWidth="3.6" />
        </>
      );
    // 远程护盾传输：蓝盾 + 向外发射箭头
    case 'remoteShield':
      return (
        <>
          <path d="M14 7L23 11V18C23 23.5 19 27 14 29C9 27 5 23.5 5 18V11Z" fill={tint} fillOpacity="0.48" stroke={tint} strokeWidth="2" />
          <path d="M14 13V22M10 17.5H18" stroke={accent} strokeWidth="2.4" />
          <path d="M25 14L31 18L25 22" stroke={accent} strokeWidth="2.2" />
        </>
      );
    // 护盾超载：护盾 + 闪电
    case 'shieldOvercharger':
      return (
        <>
          <path d="M18 4L30 9V18C30 25.5 24.5 30 18 33C11.5 30 6 25.5 6 18V9Z" fill={tint} fillOpacity="0.38" stroke={tint} strokeWidth="2" />
          <path d="M20 9L12 19H18L16 28L24 17H18Z" fill={accent} />
        </>
      );
    // 自适应护盾/抗性力场：蜂巢六边形双层力场
    case 'hardener':
      return (
        <>
          <polygon points="18,4 30,11 30,25 18,32 6,25 6,11" fill={tint} fillOpacity="0.35" stroke={tint} strokeWidth="2.2" />
          <polygon points="18,10 25,14 25,22 18,26 11,22 11,14" fill={accent} fillOpacity="0.35" stroke={accent} strokeWidth="1.5" />
        </>
      );
    // 装甲附板：暖金铜厚重铆钉重甲钢板
    case 'armorPlate':
      return (
        <>
          <path d="M6 10L11 6H25L30 10V26L25 30H11L6 26Z" fill={tint} fillOpacity="0.52" stroke={tint} strokeWidth="2.2" />
          <path d="M10 14H26M10 22H26" stroke={accent} strokeWidth="1.6" strokeOpacity="0.8" />
          <circle cx="11" cy="10" r="1.4" fill={accent} />
          <circle cx="25" cy="10" r="1.4" fill={accent} />
          <circle cx="11" cy="26" r="1.4" fill={accent} />
          <circle cx="25" cy="26" r="1.4" fill={accent} />
        </>
      );
    // 装甲抗性膜：斜纹重甲棱板
    case 'armorResist':
      return (
        <>
          <path d="M6 10L11 6H25L30 10V26L25 30H11L6 26Z" fill={tint} fillOpacity="0.4" stroke={tint} strokeWidth="2" />
          <path d="M11 25L25 11M11 17L17 11M19 25L25 19" stroke={accent} strokeWidth="2.2" />
        </>
      );
    // 装甲维修器：暖金重甲框 + 醒目白色大十字 +
    case 'armorRepairer':
      return (
        <>
          <path d="M6 10L11 6H25L30 10V26L25 30H11L6 26Z" fill={tint} fillOpacity="0.45" stroke={tint} strokeWidth="2.1" />
          <path d="M18 11V25M11 18H25" stroke={accent} strokeWidth="3.6" />
        </>
      );
    // 远程装甲维修：暖金十字 + 外发箭头
    case 'remoteArmor':
      return (
        <>
          <rect x="6" y="9" width="16" height="18" rx="2" fill={tint} fillOpacity="0.48" stroke={tint} strokeWidth="2" />
          <path d="M14 13V23M9 18H19" stroke={accent} strokeWidth="2.6" />
          <path d="M25 13L31 18L25 23" stroke={accent} strokeWidth="2.2" />
        </>
      );
    // 损伤控制：三层全抗翡翠三角盾心
    case 'damageControl':
      return (
        <>
          <polygon points="18,4 32,29 4,29" fill={tint} fillOpacity="0.38" stroke={tint} strokeWidth="2.2" />
          <polygon points="18,12 25,25 11,25" fill={accent} fillOpacity="0.82" />
        </>
      );
    // 结构强化：交叉钢骨桁架
    case 'hullPlate':
      return (
        <>
          <rect x="6" y="7" width="24" height="22" rx="1.5" fill={tint} fillOpacity="0.3" stroke={tint} strokeWidth="2.2" />
          <path d="M7 8L29 28M29 8L7 28M18 7V29" stroke={accent} strokeWidth="2" />
        </>
      );
    // 远程结构维修
    case 'remoteHull':
      return (
        <>
          <rect x="5" y="9" width="17" height="18" rx="1.5" fill={tint} fillOpacity="0.35" stroke={tint} strokeWidth="2" />
          <path d="M13.5 13V23M8.5 18H18.5" stroke={accent} strokeWidth="2.6" />
          <path d="M25 13L31 18L25 23" stroke={accent} strokeWidth="2.2" />
        </>
      );
    // 锚定支架：战锚
    case 'anchor':
      return (
        <>
          <circle cx="18" cy="8" r="3" fill="none" stroke={accent} strokeWidth="2" />
          <path d="M18 11V29M11 15H25M8 23C9 28 13 30 18 30C23 30 27 28 28 23" stroke={tint} strokeWidth="2.6" />
        </>
      );
    // 电容注入器：电池外框 + 亮黄实心闪电
    case 'capBooster':
      return (
        <>
          <rect x="8" y="6" width="20" height="25" rx="3" fill={tint} fillOpacity="0.3" stroke={tint} strokeWidth="2" />
          <path d="M14 4H22" stroke={tint} strokeWidth="2.5" />
          <path d="M20 9L12 19H18L16 28L24 17H18Z" fill={accent} />
        </>
      );
    // 远程传电
    case 'remoteEnergy':
      return (
        <>
          <path d="M16 6L7 19H14L12 30L22 16H15Z" fill={tint} stroke={accent} strokeWidth="1.2" />
          <path d="M24 13L31 18L24 23" stroke={accent} strokeWidth="2.3" />
        </>
      );
    // 能量中和器：击碎闪电 + 红叉
    case 'neut':
      return (
        <>
          <path d="M18 5L9 19H16L14 31L24 16H17Z" fill={tint} fillOpacity="0.72" stroke={tint} strokeWidth="1.5" />
          <path d="M23 22L31 30M31 22L23 30" stroke={accent} strokeWidth="2.6" />
        </>
      );
    // 能量吸取器：双向吸血闪电
    case 'nos':
      return (
        <>
          <path d="M20 5L11 19H18L16 31L26 16H19Z" fill={tint} fillOpacity="0.78" stroke={accent} strokeWidth="1.3" />
          <path d="M5 13L10 9M5 13L10 17" stroke={accent} strokeWidth="2" />
        </>
      );
    // 武器伤害增幅：准星 + 向上大箭头 ▲
    case 'damageAmp':
      return (
        <>
          <circle cx="14" cy="21" r="8" fill={tint} fillOpacity="0.32" stroke={tint} strokeWidth="2" />
          <circle cx="14" cy="21" r="2.5" fill={accent} />
          <path d="M26 28V8M21 13L26 7L31 13" stroke={accent} strokeWidth="2.8" />
        </>
      );
    // 停滞缠绕光束（网子）：高辨识度八向蜘蛛网
    case 'web':
      return (
        <>
          <polygon points="18,4 28,9 32,18 28,27 18,32 8,27 4,18 8,9" fill={tint} fillOpacity="0.22" stroke={tint} strokeWidth="1.8" />
          <polygon points="18,10 24,13 26,18 24,23 18,26 12,23 10,18 12,13" fill="none" stroke={accent} strokeWidth="1.4" />
          <path d="M18 4V32M4 18H32M8 9L28 27M28 9L8 27" stroke={tint} strokeWidth="1.6" />
        </>
      );
    // 反跃迁扰频器（短反）：锁定环 + 醒目红色斜锁
    case 'scram':
      return (
        <>
          <circle cx="18" cy="18" r="11" fill={tint} fillOpacity="0.32" stroke={tint} strokeWidth="2.6" />
          <path d="M11 11L25 25M25 11L11 25" stroke={accent} strokeWidth="3" />
        </>
      );
    // 反跃迁干扰器（长反）：锁链断环
    case 'point':
      return (
        <>
          <circle cx="18" cy="18" r="11" fill={tint} fillOpacity="0.26" stroke={tint} strokeWidth="2.2" strokeDasharray="6 3" />
          <circle cx="18" cy="18" r="5" fill={tint} fillOpacity="0.7" stroke={accent} strokeWidth="1.8" />
          <path d="M18 3V9M18 27V33M3 18H9M27 18H33" stroke={accent} strokeWidth="2" />
        </>
      );
    // 拦截力场泡泡
    case 'bubble':
      return (
        <>
          <circle cx="18" cy="18" r="13" fill={tint} fillOpacity="0.25" stroke={tint} strokeWidth="2.2" strokeDasharray="4 3" />
          <circle cx="18" cy="18" r="5.5" fill={accent} fillOpacity="0.85" />
        </>
      );
    // ECM 电子干扰：锯齿电波 + 切断线
    case 'ecm':
      return (
        <>
          <path d="M4 18H10L13 9L18 27L23 11L26 18H32" stroke={tint} strokeWidth="2.6" />
          <path d="M8 28L28 8" stroke={accent} strokeWidth="2.2" />
        </>
      );
    // 目标标记：四角大准星 + 红心
    case 'painter':
      return (
        <>
          <path d="M5 13V6H12M24 6H31V13M31 23V30H24M12 30H5V23" stroke={tint} strokeWidth="2.4" />
          <circle cx="18" cy="18" r="5.5" fill={tint} fillOpacity="0.75" stroke={accent} strokeWidth="1.6" />
        </>
      );
    // 传感器/跟踪压制
    case 'ewarDebuff':
      return (
        <>
          <circle cx="15" cy="16" r="8" fill={tint} fillOpacity="0.28" stroke={tint} strokeWidth="2" />
          <path d="M26 9V28M21 23L26 29L31 23" stroke={accent} strokeWidth="2.5" />
        </>
      );
    // 传感器增强/跟踪计算机/ECCM
    case 'sensorBoost':
      return (
        <>
          <circle cx="18" cy="18" r="11" fill={tint} fillOpacity="0.24" stroke={tint} strokeWidth="2" />
          <circle cx="18" cy="18" r="5" fill={accent} fillOpacity="0.7" />
          <path d="M18 3V10M18 26V33M3 18H10M26 18H33" stroke={accent} strokeWidth="2" />
        </>
      );
    // 跃迁稳定器
    case 'warpStab':
      return (
        <>
          <polygon points="18,4 22,14 32,18 22,22 18,32 14,22 4,18 14,14" fill={tint} fillOpacity="0.52" stroke={accent} strokeWidth="1.6" />
          <circle cx="18" cy="18" r="3" fill={accent} />
        </>
      );
    // 隐身装置：幽灵眼纹 + 隐匿斜线
    case 'cloak':
      return (
        <>
          <path d="M4 18C8 10 13 8 18 8C23 8 28 10 32 18C28 26 23 28 18 28C13 28 8 26 4 18Z" fill={tint} fillOpacity="0.28" stroke={tint} strokeWidth="2" />
          <circle cx="18" cy="18" r="4.5" fill={tint} fillOpacity="0.75" />
          <path d="M7 29L29 7" stroke={accent} strokeWidth="2.4" />
        </>
      );
    // 相位跃闪/闪避：三连残影三角
    case 'phase':
      return (
        <>
          <polygon points="6,11 16,18 6,25" fill={tint} fillOpacity="0.32" />
          <polygon points="13,10 24,18 13,26" fill={tint} fillOpacity="0.62" />
          <polygon points="20,9 32,18 20,27" fill={accent} stroke={tint} strokeWidth="1.3" />
        </>
      );
    // 探针与雷达扫描类
    case 'scanner':
      return (
        <>
          <circle cx="18" cy="18" r="12" fill={tint} fillOpacity="0.2" stroke={tint} strokeWidth="1.9" />
          <circle cx="18" cy="18" r="6.5" fill="none" stroke={tint} strokeWidth="1.5" strokeOpacity="0.75" />
          <path d="M18 18L28 9" stroke={accent} strokeWidth="2.5" />
          <circle cx="18" cy="18" r="2.5" fill={accent} />
        </>
      );
    // 破译分析仪
    case 'hacking':
      return (
        <>
          <rect x="8" y="8" width="20" height="20" rx="2" fill={tint} fillOpacity="0.32" stroke={tint} strokeWidth="2" />
          <circle cx="15" cy="18" r="3" fill="none" stroke={accent} strokeWidth="2" />
          <path d="M18 18H25M22 18V22" stroke={accent} strokeWidth="2.2" />
        </>
      );
    // 遗迹考古分析仪
    case 'relic':
      return (
        <>
          <polygon points="18,4 31,18 18,32 5,18" fill={tint} fillOpacity="0.36" stroke={tint} strokeWidth="2.1" />
          <polygon points="18,11 24,18 18,25 12,18" fill={accent} fillOpacity="0.82" />
        </>
      );
    // 指挥链路：三向扩散广播波
    case 'command':
      return (
        <>
          <circle cx="18" cy="24" r="4" fill={accent} />
          <path d="M11 19A10 10 0 0 1 25 19" stroke={tint} strokeWidth="2.4" />
          <path d="M6 14A16 16 0 0 1 30 14" stroke={tint} strokeWidth="2.2" strokeOpacity="0.78" />
        </>
      );
    // 生物吞噬/共鸣腺体
    case 'bio':
      return (
        <>
          <circle cx="18" cy="18" r="11" fill={tint} fillOpacity="0.35" stroke={tint} strokeWidth="2" />
          <path d="M11 13L18 18L25 13M11 23L18 18L25 23" stroke={accent} strokeWidth="2.3" />
        </>
      );
    // 智械入侵链路
    case 'intrusion':
      return (
        <>
          <rect x="7" y="7" width="22" height="22" rx="2" fill={tint} fillOpacity="0.3" stroke={tint} strokeWidth="2" />
          <path d="M12 18H24M19 13L25 18L19 23" stroke={accent} strokeWidth="2.4" />
        </>
      );
    // 改装件 Rig：工业齿轮
    case 'rig':
      return (
        <>
          <circle cx="18" cy="18" r="9" fill={tint} fillOpacity="0.38" stroke={tint} strokeWidth="2.2" />
          <circle cx="18" cy="18" r="3.5" fill={accent} />
          <path d="M18 4V8M18 28V32M4 18H8M28 18H32M8 8L11 11M25 25L28 28M28 8L25 11M11 25L8 28" stroke={tint} strokeWidth="2.4" />
        </>
      );
    default:
      return (
        <>
          <rect x="9" y="9" width="18" height="18" rx="2" fill={tint} fillOpacity="0.35" stroke={tint} strokeWidth="2" />
          <rect x="14" y="14" width="8" height="8" fill={accent} fillOpacity="0.85" />
          <path d="M14 4V9M22 4V9M14 27V32M22 27V32M4 14H9M4 22H9M27 14H32M27 22H32" stroke={tint} strokeWidth="2" />
        </>
      );
  }
}

export function ModuleGlyph({ symbol }: { symbol: ModuleSymbolSpec }) {
  const accent = symbol.accent ?? '#ffffff';
  const gradId = `mg-${symbol.id}-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <svg
      viewBox="0 0 36 36"
      className="module-glyph"
      aria-hidden="true"
      fill="none"
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      <defs>
        <radialGradient id={gradId} cx="45%" cy="35%" r="65%">
          <stop offset="0%" stopColor={symbol.tint} stopOpacity="0.36" />
          <stop offset="72%" stopColor={symbol.bg} stopOpacity="0.94" />
          <stop offset="100%" stopColor="#050b13" stopOpacity="0.98" />
        </radialGradient>
      </defs>
      <circle cx="18" cy="18" r="17" fill={`url(#${gradId})`} />
      {renderShape(symbol.id, symbol.tint, accent)}
    </svg>
  );
}
