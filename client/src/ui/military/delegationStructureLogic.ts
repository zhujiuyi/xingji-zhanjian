import type { ConfigPack } from '@xj/shared/config/types';
import type { Delegation, DelegationStructureRulesPayload } from '@xj/shared/military/types';
import type { EntitySnapshot } from '@xj/shared/protocol/messages';
import type { TurretRules } from '@xj/shared/structure/types';

/**
 * 托管授权“建筑操作”（M5 任务 13；《宇宙结构与社交设计》11.3）的纯逻辑：
 * 被授权人替授权人设置其军团建筑的炮台交战规则（DelegationStructureRules 396）。
 * 被授权人看不到对方建筑当前的规则，所以每条规则三态：不改 / 开 / 关，只发要改的项。
 */

export type RuleChoice = 'keep' | 'on' | 'off';
export type RuleChoices = Record<keyof TurretRules, RuleChoice>;

export const keepAll = (): RuleChoices => ({ aggressors: 'keep', hostileTagged: 'keep', hostileNpc: 'keep' });

/** 收到的、带“建筑操作”权限的授权（授权人去重，按名字排序） */
export function structureGrantors(received: readonly Pick<Delegation, 'grantorId' | 'grantorName' | 'permissions'>[]): { id: number; name: string }[] {
  const m = new Map<number, string>();
  for (const d of received) if (d.permissions.includes('structure')) m.set(d.grantorId, d.grantorName);
  return [...m].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'zh'));
}

/** 只含要改的规则；全是“不改”时返回 null */
export function turretRulesPatch(c: RuleChoices): Partial<TurretRules> | null {
  const out: Partial<TurretRules> = {};
  for (const k of Object.keys(c) as (keyof TurretRules)[]) if (c[k] !== 'keep') out[k] = c[k] === 'on';
  return Object.keys(out).length ? out : null;
}

export function structureRulesPayload(structureId: number, c: RuleChoices): DelegationStructureRulesPayload | null {
  const patch = turretRulesPatch(c);
  return Number.isSafeInteger(structureId) && structureId > 0 && patch ? { structureId, turretRules: patch } : null;
}

export interface VisibleTurret {
  structureId: number;
  name: string;
  ticker: string;
}

/** 当前星系里看得到的、带炮台的玩家建筑（从太空实体快照取；不是本军团的也列出，服务器核对权限） */
export function visibleTurrets(snaps: Iterable<Pick<EntitySnapshot, 'name' | 'typeKey' | 'structure'>>, pack: Pick<ConfigPack, 'structureTypes' | 'names'>): VisibleTurret[] {
  const out: VisibleTurret[] = [];
  for (const s of snaps) {
    const st = s.structure;
    if (!st || !pack.structureTypes[st.typeKey]?.turret) continue;
    out.push({ structureId: st.structureId, name: s.name || pack.names[st.typeKey] || st.typeKey, ticker: st.ownerTicker });
  }
  return out.sort((a, b) => a.structureId - b.structureId);
}
