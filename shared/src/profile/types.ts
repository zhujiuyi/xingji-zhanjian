import type { PortraitKey } from '../appearance/types';
import type { FactionKey } from '../config/types';

export const PROFILE_ACCESS = ['self', 'corp', 'public'] as const;
export type ProfileAccess = typeof PROFILE_ACCESS[number];
export const PROFILE_SECTIONS = ['combat', 'fiefs', 'exploration', 'industry', 'contribution', 'wealth', 'history', 'achievements'] as const;
export type ProfileSection = typeof PROFILE_SECTIONS[number];
export type ProfilePrivacy = Record<ProfileSection, ProfileAccess>;
export const DEFAULT_PROFILE_PRIVACY: ProfilePrivacy = {
  combat: 'public', fiefs: 'public', exploration: 'self', industry: 'self', contribution: 'self', wealth: 'self', history: 'self', achievements: 'self',
};

export const PROFILE_EVENTS = ['kill', 'signal', 'rift', 'rank', 'loyalty', 'fiefGain', 'fiefLoss', 'auction'] as const;
export type ProfileEvent = typeof PROFILE_EVENTS[number];

export const LEADERBOARD_PERIODS = ['week', 'month', 'all'] as const;
export type LeaderboardPeriod = typeof LEADERBOARD_PERIODS[number];
export const LEADERBOARD_METRICS = ['killValue', 'killLossRatio', 'signals', 'discoveries', 'industry', 'contribution', 'wealth'] as const;
export type LeaderboardMetric = typeof LEADERBOARD_METRICS[number];
export const METRIC_SECTION: Record<LeaderboardMetric, ProfileSection> = {
  killValue: 'combat', killLossRatio: 'combat', signals: 'exploration', discoveries: 'exploration', industry: 'industry', contribution: 'contribution', wealth: 'wealth',
};

export interface AchievementView {
  key: string;
  category: string;
  name: string;
  goal?: string;
  points: number;
  trainingPoints: number;
  earnedAt: number | null;
}

export interface ProfileView {
  bounty?: number;
  id: number;
  name: string;
  faction: FactionKey;
  background: string;
  /** 效忠对象：NPC 势力 key 或玩家势力 `pf:<编号>` */
  loyalty: FactionKey | `pf:${number}` | null;
  /** 效忠对象名与爵位名（服务器按 NPC / 玩家势力换算好） */
  loyaltyName?: string;
  rankName?: string;
  rank: number;
  corp: string | null;
  portrait: PortraitKey;
  title: string | null;
  titles?: string[];
  own: boolean;
  privacy?: ProfilePrivacy;
  combat?: { kills: number; losses: number; killValue: number; lossValue: number; largestBattle: { ships: number; at: number } | null };
  exploration?: { signals: number; rifts: number; firstDiscoveries: number; archivePages: number };
  fiefs?: { name: string; heldSince: number | null; lostAt: number | null }[];
  history?: { event: 'rank' | 'loyalty'; at: number; value: string }[];
  achievements?: { points: number; items: AchievementView[] };
}

export interface LeaderboardEntry {
  id: number;
  name: string;
  value: number | null;
}
