import type { RouteKey } from '../config/types';

export const PHASE_ANCHOR_KEY = 'deploy_phase_anchor';

export interface DeploymentThreat {
  route?: RouteKey;
  hatchLimit: number;
}

/** 备货里保留其它部署件，按本次接敌对象优先展开对应的一个。 */
export function deploymentPriority(typeKey: string, pointDefense: boolean, target: DeploymentThreat): number {
  return Number((target.route === 'xiangwei' && typeKey === PHASE_ANCHOR_KEY) || (target.hatchLimit > 0 && pointDefense));
}

/** 相位锚只减半规避带来的减伤，规避倍率仍由所装模块决定。 */
export function phaseEvasionDamageMultiplier(multiplier: number, anchored: boolean): number {
  return 1 - (1 - multiplier) * (anchored ? 0.5 : 1);
}
