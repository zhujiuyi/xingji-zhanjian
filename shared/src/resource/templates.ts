import type { ExplorationSiteTemplate } from '../config/types';
import type { DepositKind, ResourceCatalog, ResourceRegion } from './config';

export function resourceTemplateKey(kind: DepositKind, tier: number, rift = false): string {
  return `${rift ? 'rift_' : ''}resource_${kind}_t${tier}`;
}

export function resourceTemplateKind(key: string): DepositKind {
  if (key.startsWith('resource_ice_')) return 'ice';
  if (key.startsWith('resource_gas_') || key.startsWith('rift_resource_gas_')) return 'gas';
  return 'ore';
}

export function resourceTemplateAllowed(catalog: ResourceCatalog, template: ExplorationSiteTemplate, region: ResourceRegion): boolean {
  if (template.kind !== 'resource') return true;
  const kind = resourceTemplateKind(template.key);
  if (kind === 'ore') return true;
  return Object.values(catalog[kind].types).some(({ regions }) => (regions as readonly ResourceRegion[]).includes(region));
}

export function buildResourceTemplates(
  sites: Readonly<Record<string, ExplorationSiteTemplate>>,
): Record<string, ExplorationSiteTemplate> {
  const output: Record<string, ExplorationSiteTemplate> = {};
  for (const template of Object.values(sites)) {
    if (template.kind !== 'resource' || template.riftOnly || resourceTemplateKind(template.key) !== 'ore') continue;
    for (const [kind, name] of [['ice', '漂浮冰带'], ['gas', '凝聚气云']] as const) {
      const key = resourceTemplateKey(kind, template.tier);
      output[key] = { ...template, key, names: [name], resources: undefined };
    }
  }
  for (const tier of [3, 4, 5]) {
    for (const [kind, name] of [['gas', '寂灭余烬气云'], ['ore', '裂隙富矿脉']] as const) {
      const key = resourceTemplateKey(kind, tier, true);
      output[key] = { key, tier, kind: 'resource', band: 'green', names: [name], riftOnly: true };
    }
  }
  return output;
}
