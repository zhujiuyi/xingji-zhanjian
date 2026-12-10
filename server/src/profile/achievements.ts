import type { AchievementView } from '@xj/shared/profile/types';

export interface AchievementProgress {
  battleships: number;
  signals: number;
  raidTypes: number;
  rank: number;
  auctions: number;
  commanded: number;
  firstDiscoveries: number;
  production: number;
  trade: number;
  corp: number;
  deepRift: number;
  mentorMilestones?: number;
}

interface Definition extends Omit<AchievementView, 'earnedAt'> {
  progress: keyof AchievementProgress;
  threshold: number;
  title?: string;
  cosmetic?: boolean;
}

export const ACHIEVEMENTS: readonly Definition[] = [
  { key: 'battleship', category: '战斗', name: '打破战列线', goal: '首次击毁一艘玩家战列舰', points: 15, trainingPoints: 1500, progress: 'battleships', threshold: 1 },
  { key: 'surveyor', category: '探索', name: '百星测绘', goal: '定位 100 个信号', points: 25, trainingPoints: 3000, progress: 'signals', threshold: 100, title: '百星测绘员' },
  { key: 'raids', category: '战斗', name: '三座险境', goal: '完成三种团队空间', points: 40, trainingPoints: 5000, progress: 'raidTypes', threshold: 3, title: '险境同行者', cosmetic: true },
  { key: 'baron', category: '势力', name: '新晋贵族', goal: '取得男爵或同等级爵位', points: 20, trainingPoints: 2000, progress: 'rank', threshold: 3 },
  { key: 'auction', category: '贸易', name: '一锤定音', goal: '带领军团首次赢得封地竞拍', points: 15, trainingPoints: 1500, progress: 'auctions', threshold: 1 },
  { key: 'command', category: '指挥', name: '百舰战列', goal: '参与指挥 100 艘以上的舰队作战', points: 40, trainingPoints: 5000, progress: 'commanded', threshold: 100, title: '百舰指挥官' },
  { key: 'discoverer', category: '世界', name: '首个发现者', goal: '成为一套档案的首个发现者', points: 50, trainingPoints: 5000, progress: 'firstDiscoveries', threshold: 1, title: '首个发现者', cosmetic: true },
  { key: 'industry', category: '产业', name: '第一批成品', goal: '交付首批工业产品', points: 5, trainingPoints: 500, progress: 'production', threshold: 1 },
  { key: 'trade', category: '贸易', name: '首笔成交', goal: '完成一次市场交易', points: 5, trainingPoints: 500, progress: 'trade', threshold: 1 },
  { key: 'corp', category: '社交', name: '找到同伴', goal: '加入军团', points: 5, trainingPoints: 500, progress: 'corp', threshold: 1 },
  { key: 'deepRift', category: '探索', name: '深层回声', points: 30, trainingPoints: 3000, progress: 'deepRift', threshold: 1, title: '裂隙行者' },
  { key: 'mentor', category: '社交', name: '引路人', goal: '学员累计达成 5 项导师里程碑', points: 20, trainingPoints: 0, progress: 'mentorMilestones', threshold: 5, title: '引路人' },
];

export function achieved(points: AchievementProgress): Definition[] {
  return ACHIEVEMENTS.filter((def) => (points[def.progress] ?? 0) >= def.threshold);
}

export function achievementViews(earned: ReadonlyMap<string, number>, own: boolean): AchievementView[] {
  return ACHIEVEMENTS.filter((def) => earned.has(def.key) || (own && !!def.goal)).map((def) => ({
    key: def.key, category: def.category, name: def.name, goal: def.goal, points: def.points,
    trainingPoints: def.trainingPoints, earnedAt: earned.get(def.key) ?? null,
  }));
}
