import type { StarMap } from '../world/starMap';

export type GmRole = 'gmObserver' | 'gmAdmin';
export type GmAccountStatus = 'pending' | 'active' | 'banned' | 'deleting';

export interface GmIdentity {
  id: number;
  email: string;
  role: GmRole;
}

export interface GmCharacterSummary {
  id: number;
  name: string;
  origin: string;
  loyalty: string | null;
  baseStationId: number;
  deleting: boolean;
}

export interface GmAccountView {
  id: number;
  email: string;
  role: 'player' | GmRole;
  status: GmAccountStatus;
  createdAt: number;
  character: GmCharacterSummary | null;
}

export interface GmItemView {
  id: number;
  typeKey: string;
  name: string;
  quantity: number;
  locationType: string;
  locationId: number;
  stationName?: string;
  reclaimable: boolean;
}

export interface GmCharacterDetail {
  character: GmCharacterSummary;
  baseStationName: string;
  balance: number;
  availableContribution: number;
  rank: number;
  security: number;
  tradeFrozen: boolean;
  online: boolean;
  items: GmItemView[];
  nextItemId?: number;
}

export interface GmAccountSearch {
  accounts: GmAccountView[];
  nextId?: number;
}

export interface GmAuditRow {
  id: number;
  actorId: number;
  action: string;
  targetKind: string | null;
  targetId: number | null;
  params: Record<string, unknown>;
  result: Record<string, unknown>;
  at: number;
}

export interface GmAuditView {
  operations: GmAuditRow[];
  nextId?: number;
  economy: { day: number; code: string; total: number; count: number }[];
  itemEconomy: { day: number; code: string; typeKey: string; total: number; count: number }[];
  latestCheck: { id: number; at: number; ok: boolean; alerts: number } | null;
  alerts: { id: number; kind: string; target: string; details: Record<string, unknown> }[];
}

export interface GmSimulationView {
  logs: { id: number; faction: string; kind: string; text: string; at: number; data: Record<string, unknown> }[];
  economy: {
    money: number; produced: number; recycled: number; npcPurchase: number; bountyAndMission: number;
    transactions: number; npcTransactions: number; npcVolume: number; totalVolume: number;
    wealth: number; richestTenth: number;
    sampledHourly: { activity: 'mission' | 'courier'; completed: number; hours: number; income: number }[];
    shortages: { owner: string; regionId: number; category: string; ratio: number }[];
  };
}

export type GmMapEdit =
  | { kind: 'system'; id: number; name: string; py: string; skybox: string }
  | { kind: 'planet'; id: number; name: string; visual: string }
  | { kind: 'station'; id: number; name: string };

export interface GmMapView {
  baseVersion: string;
  revision: number;
  map: StarMap;
  skyboxes: string[];
  planetVisuals: string[];
}

export interface GmMapExport {
  path: 'config/starMap/universe.json';
  map: StarMap;
}

export interface GmLeagueView {
  id: number;
  name: string;
  closedAt: number | null;
  entrants: { charId: number; name: string }[];
  fixtures: { id: number; firstId: number; secondId: number; at: number; firstScore: number | null; secondScore: number | null }[];
}

export type GmAction = (
  | { kind: 'sensitiveWordSet' | 'sensitiveWordRemove'; word: string }
  | { kind: 'currency'; charId: number; amount: number }
  | { kind: 'grant'; charId: number; typeKey: string; quantity: number }
  | { kind: 'reclaim'; charId: number; itemId: number; quantity: number }
  | { kind: 'ban'; accountId: number; banned: boolean }
  | { kind: 'announce'; title: string; text: string; level: 'important' | 'urgent' }
  | { kind: 'maintenance'; cancel: boolean }
  | { kind:'activate'|'resetPassword'; accountId:number }
  | { kind:'issueInvite' }
  | { kind:'backup' }
  | { kind:'systemMail'; title:string; text:string }
  | { kind:'revokeInvite'; inviteId:number }
  | { kind:'renameCharacter'; charId:number; name:string }
  | { kind:'rescueShip'; charId:number }
  | { kind: 'mapEdit'; baseVersion: string; revision: number; edit: GmMapEdit }
  | { kind: 'leagueCreate'; name: string }
  | { kind: 'leagueEnter'; leagueId: number; charId: number }
  | { kind: 'leaguePair'; leagueId: number; firstId: number; secondId: number; at: number }
  | { kind: 'leagueResult'; leagueId: number; matchId: number; firstScore: number; secondScore: number }
  | { kind: 'leagueClose'; leagueId: number }
) & { reason?: string };

export interface GmActionResult {
  oneTimeValue?:string;
  auditId: number;
  result: Record<string, unknown>;
}
