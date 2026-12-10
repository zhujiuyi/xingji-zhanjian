export interface FleetGroupMember {
  charId: number;
  name: string;
  online: boolean;
  systemId: number | null;
  shipId: number | null;
  links: string[];
}

export interface FleetGroupView {
  group: { id: number; leaderId: number; members: FleetGroupMember[] } | null;
  invites: { groupId: number; leader: string }[];
  broadcast: { systemId: number; target: number; name: string } | null;
}

export type FleetGroupAction =
  | { action: 'create' | 'leave' | 'disband' }
  | { action: 'accept' | 'decline'; groupId: number }
  | { action: 'kick' | 'transfer'; charId: number }
  | { action: 'broadcast' | 'warp'; target: number };

export const GROUP_WARP_RADIUS_M = 20_000;
