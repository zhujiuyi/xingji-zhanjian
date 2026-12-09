import type { FactionKey } from '../config/types';
import { isPlayerFactionKey, type PolityKey } from '../nation/types';
import type { SecurityBand, StarMap, ZoneKind } from '../world/starMap';

/**
 * 领土控制层与安全等级（M6 任务 4，工程决定 3）。服务器和客户端共用，只写一份。
 * 规格：《宇宙结构与社交设计》5.1、5.6；《势力爵位与领地系统》1.2（首府规则）、10 第 5 条。
 *
 * - 星系控制者 = 首府星球的控制者，星域控制者 = 首府星系的控制者；新手星系、万象星域永远不变（锁定）。
 * - 安全等级按 5.6 由“星系控制者 + 开服归属（原势力）”算出：
 *   原势力控制 → 原值（5.1）；另一个 NPC 势力（边境战争夺取、招安并入）→ min(原值, 0.2)；玩家势力 → 0.0；无主 → min(原值, 0.0)。
 *   无主区（原值 0.0）被效忠军团以 NPC 势力名义占领仍为 0.0（min 自然成立）。
 * - 被原势力收复：保持收复前一刻的安全值 72 小时，之后恢复原值（暂定）。
 */

/** 被原势力收复后恢复原安全值的等待时长（5.6，暂定 72 小时） */
export const SECURITY_RESTORE_MS = 72 * 3600_000;
/** 另一个 NPC 势力控制（边境战争夺取、玩家势力被招安并入）的安全值上限（5.6：低安 0.2） */
export const SECURITY_OTHER_NPC = 0.2;
/** 玩家势力控制的安全值（5.6：无安 0.0） */
export const SECURITY_PLAYER = 0.0;
/** 无主（原属某势力、现在没有控制者）的安全值上限 */
export const SECURITY_UNOWNED = 0.0;

/** 安全档位：≥ 0.5 高安，> 0 低安，其余无安（5.1 的取值 1.0 / 0.9、0.4 / 0.3 / 0.2、0.0 与星图 band 一致） */
export function securityBandOf(security: number): SecurityBand {
  if (security >= 0.5) return 'high';
  if (security > 0.05) return 'low';
  return 'null';
}

/** 一个星系算安全等级要的静态信息（取自星图） */
export interface SystemSecurityBase {
  /** 原始安全值（5.1，星图 security） */
  security: number;
  /** 开服归属（原势力；万象、无主区为 null） */
  origin: FactionKey | null;
  /** 控制权锁定：新手星系、万象星域永远不变 */
  locked: boolean;
}

/** 星系是否锁定控制权（新手星系、万象星域） */
export function isControlLocked(sys: { isNewbie: boolean; permanentDirect?: boolean }, zone: ZoneKind): boolean {
  return sys.isNewbie || !!sys.permanentDirect || zone === 'wanxiang';
}

/** 从星图取一个星系的静态安全信息 */
export function systemSecurityBase(map: StarMap, systemId: number): SystemSecurityBase {
  const s = map.systems[systemId];
  const zone = map.regions[s.regionId]?.zone ?? 'deepWild';
  return { security: s.security, origin: s.faction, locked: isControlLocked(s, zone) };
}

/** 按 5.6 由控制者算安全值（不含收复后的 72 小时保持） */
export function securityForController(base: SystemSecurityBase, controller: PolityKey | null): number {
  if (base.locked) return base.security;
  if (controller != null && controller === base.origin) return base.security;
  if (controller == null) return Math.min(base.security, SECURITY_UNOWNED);
  if (isPlayerFactionKey(controller)) return SECURITY_PLAYER;
  return Math.min(base.security, SECURITY_OTHER_NPC);
}

/** 收复后的安全值保持：held = 收复前一刻的安全值，restoreAt = 恢复原值的时刻 */
export interface SecurityRecovery {
  held: number;
  recapturedAt: number;
  restoreAt: number;
}

/** 当前生效的安全值：收复保持期内取 held，否则按控制者算 */
export function effectiveSecurity(base: SystemSecurityBase, controller: PolityKey | null, recovery: SecurityRecovery | null, now: number): number {
  const normal = securityForController(base, controller);
  if (recovery && now < recovery.restoreAt && controller != null && controller === base.origin) return Math.min(normal, recovery.held);
  return normal;
}

/**
 * 星系控制者从 from 变成 to 时的收复保持：只有原势力从别人手里收回（from ≠ 原势力、to = 原势力）才保持；
 * held = 变化前一刻生效的安全值（prevEffective），已经不低于原值就不必保持（返回 null）。其他变化一律清掉保持（null）。
 */
export function recoveryOnChange(base: SystemSecurityBase, from: PolityKey | null, to: PolityKey | null, prevEffective: number, at: number): SecurityRecovery | null {
  if (base.locked || base.origin == null || to !== base.origin || from === base.origin) return null;
  if (prevEffective >= base.security) return null;
  return { held: prevEffective, recapturedAt: at, restoreAt: at + SECURITY_RESTORE_MS };
}

/** 一个星系的安全等级视图（服务器 securityInfo、客户端星图共用） */
export interface SystemSecurityView {
  systemId: number;
  /** 当前生效的安全值 */
  security: number;
  band: SecurityBand;
  /** 原始安全值（5.1） */
  base: number;
  /** 收复保持期内：恢复原值的时刻；否则 null */
  restoreAt: number | null;
}
