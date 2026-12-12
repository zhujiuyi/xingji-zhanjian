import {baseOf} from '../tech/spec';
import type { ModuleType, RouteKey } from '../config/types';

export const PHASE_ANCHOR_KEY = 'deploy_phase_anchor';
export const DEPLOYMENT_ABANDON_S = 7_200;

export interface PointDefenseSpec {
  radius: number;
  cycleS: number;
  limit: number;
  damage: number;
  maxSignature: number;
}

export function pointDefenseSpec(type: ModuleType): PointDefenseSpec | undefined {
  const p = type.params;
  if (!p?.missilesPerCycle) return undefined;
  return {
    radius: type.optimal ?? p.optimal ?? p.range ?? 1_500,
    cycleS: type.cycleTime ?? p.cycleS ?? 5,
    limit: p.missilesPerCycle,
    damage: p.aoeDamage ?? 0,
    maxSignature: p.maxSignature ?? 60,
  };
}

export interface DeploymentThreat {
  route?: RouteKey;
  hatchLimit: number;
}

/** 备货里保留其它部署件，按本次接敌对象优先展开对应的一个。 */
export function deploymentPriority(typeKey: string, pointDefense: boolean, target: DeploymentThreat): number {
  return Number((target.route === 'xiangwei' && baseOf(typeKey) === PHASE_ANCHOR_KEY) || (target.hatchLimit > 0 && pointDefense));
}

/** 相位锚只减半规避带来的减伤，规避倍率仍由所装模块决定。 */
export function phaseEvasionDamageMultiplier(multiplier: number, anchored: boolean): number {
  return 1 - (1 - multiplier) * (anchored ? 0.5 : 1);
}
