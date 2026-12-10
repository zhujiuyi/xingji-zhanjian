import type { FactionKey, RouteKey, ShipClassKey } from '../config/types';

export interface FusionComponent {
  hull: string;
  mechanic: string;
  parameters: string[];
  equipment: string;
}

export interface FusionDesign {
  name: string;
  components: [FusionComponent, FusionComponent];
}

export interface FusionConfig {
  researchDataFraction: number;
  researchMaterials: Record<string, number>;
  replicaEffect: number;
  fusionEffect: number;
  manufacturingRatio: number;
  designs: Record<string, FusionDesign>;
}

export interface FusionOriginalView {
  hull: string;
  faction: FactionKey;
  route: RouteKey;
  blueprint: string;
  itemId: number | null;
}

export interface FusionProjectView {
  hull: string;
  shipClass: ShipClassKey;
  blueprint: string;
  originals: [FusionOriginalView, FusionOriginalView];
  materials: { typeKey: string; need: number; fundedNeed: number; have: number }[];
  poolCost: number;
  researched: boolean;
}

export interface FusionListView {
  canResearch: boolean;
  projects: FusionProjectView[];
}

export interface FusionResearchRequest {
  hull: string;
  originalIds: [number, number];
  useContributionPool?: boolean;
}

export interface FusionResearchResult {
  hull: string;
  blueprintItemId: number;
}

export interface ReplicaBlueprintView {
  itemId: number;
  product: string;
  stock: boolean;
  locked: boolean;
  stationId: number;
  /** 借给其他成员的原件：持有人（只在领袖查看时列出，可强制收回） */
  holder?: { charId: number; name: string };
}

export interface ReplicaFinishedItemView {
  itemId: number;
  typeKey: string;
  quantity: number;
}

const REPLICA_MODULE_PREFIX = 'replica_';
export const replicaModuleKey = (typeKey: string): string => `${REPLICA_MODULE_PREFIX}${typeKey}`;
export const isReplicaModuleKey = (typeKey: string): boolean => typeKey.startsWith(REPLICA_MODULE_PREFIX);
