import type { InvasionStage, RiftDepth, RiftEnvironment, WorldEventConfig } from '../pve/worldEventConfig';
import type { Modifier, ShipClassKey } from '../config/types';

export const INVASION_LABEL = { raid: '大劫掠', awakening: '守墓者苏醒', swarm: '荒巢潮' } as const;
export const INVASION_STAGE_LABEL: Record<InvasionStage, string> = {
  omen: '预兆', outbreak: '爆发', invaded: '受侵', siege: '围困', lost: '失守', spreading: '蔓延', won: '已击退', failed: '失守结束',
};
export const RIFT_ENVIRONMENT_LABEL: Record<RiftEnvironment, string> = { magnetic: '磁暴', gravity: '引力潮', entropy: '熵蚀', silence: '寂静' };
export const RIFT_DEPTH_LABEL: Record<RiftDepth, string> = { 1: '浅层', 2: '中层', 3: '深层' };

export function worldEventRanks<T extends { charId: number; points: number }>(entries: readonly T[], config: WorldEventConfig['scoring']): (T & { rank: 1 | 2 | 3 })[] {
  const sorted = entries.filter((p) => p.points > 0).sort((a, b) => b.points - a.points || a.charId - b.charId);
  const total = sorted.reduce((sum, p) => sum + p.points, 0);
  return sorted.flatMap((p, i) => {
    const share = p.points / total;
    const rank = i === 0 ? 3 : share >= config.mainShare ? 2 : share >= config.participationShare ? 1 : 0;
    return rank ? [{ ...p, rank }] : [];
  });
}

export function riftShipCost(config: WorldEventConfig['rift'], depth: RiftDepth, cls: ShipClassKey): number | null {
  if (depth !== 1 && cls === 'battlecruiser') return null;
  return config.classCost[cls] ?? null;
}

/** 裂隙航行只减轻负面效果，10%/级；环境正向增益维持配置值。 */
export function riftModifiers(config: WorldEventConfig['rift'], environment: RiftEnvironment, skill: number): Modifier[] {
  const attrs: Record<RiftEnvironment, [string, string]> = {
    magnetic: ['shieldHp', 'scanStrength'],
    gravity: ['maxSpeed', 'armorHp'],
    entropy: ['energyRegen', 'weaponDamage'],
    silence: ['lockRange', 'cloakStrength'],
  };
  const [bad, good] = attrs[environment];
  const { penalty, bonus } = config.environments[environment];
  return [{ attr: bad, op: 'pct', value: -penalty * (1 - 0.1 * Math.max(0, Math.min(skill, 5))) }, { attr: good, op: 'pct', value: bonus }];
}
