export const ARENA_TEAM_SIZES = [1, 2, 3, 4, 5] as const;
export type ArenaTeamSize = typeof ARENA_TEAM_SIZES[number];
export type ArenaSide = 'a' | 'b';
export type ArenaWinner = ArenaSide | 'draw';
export const ARENA_STATION_TYPE = 'station_wanxiang_hub';
export const INITIAL_ARENA_RATING = 1000;

export interface ArenaFittingView {
  fittingId: number | null;
  name: string;
  shipType: string;
}

export interface ArenaPilotView {
  characterId: number;
  name: string;
  side: ArenaSide;
  shipType: string;
  rating: number;
}

export interface ArenaFrame {
  at: number;
  ships: { characterId: number; x: number; y: number; hp: number }[];
  hits: { attackerId: number; targetId: number }[];
}

export interface ArenaMatchView {
  id: number;
  size: ArenaTeamSize;
  startsAt: number;
  endsAt: number;
  winner: ArenaWinner | null;
  pilots: ArenaPilotView[];
}

export interface ArenaReplayView extends ArenaMatchView {
  frames: ArenaFrame[];
}

export interface ArenaRatingView {
  characterId: number;
  name: string;
  rating: number;
  wins: number;
  losses: number;
  draws: number;
}

export interface ArenaView {
  eligible: boolean;
  me: ArenaRatingView;
  queue: { size: ArenaTeamSize; waitingSince: number } | null;
  waiting: Partial<Record<ArenaTeamSize, number>>;
  fittings: ArenaFittingView[];
  current: ArenaMatchView | null;
  history: ArenaMatchView[];
  leaders: ArenaRatingView[];
}

export type ArenaQueueRequest = { action: 'join'; size: ArenaTeamSize; fittingId: number | null } | { action: 'leave' };
