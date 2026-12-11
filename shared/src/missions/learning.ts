export const ROOKIE_ROUTES = {
  combat: { name: '战斗', minRank: 1, steps: [['anomaly', '完成二级异常空间'], ['bounty', '完成清剿练习或接受玩家悬赏'], ['border', '完成巡逻练习或取得边境战功']], rewards: { rapid_gun_s_imp: 1 } },
  industry: { name: '工业', minRank: 1, steps: [['refine', '精炼稀有矿'], ['frigate', '制造一艘护卫舰'], ['colony', '开一个行星殖民地']], rewards: { shuttle_spear_bpo: 1 } },
  trade: { name: '贸易', minRank: 1, steps: [['resale', '跨星系买入并售出同种商品'], ['remoteOrder', '远程挂单'], ['courier', '完成 3 单补给运输或玩家运输合同', 3]], rewards: { tieduo: 1 } },
  exploration: { name: '探索', minRank: 1, steps: [['site', '完成一个二级站点'], ['lowsec', '进入低安星系'], ['identify', '鉴定一件遗物']], rewards: { probe_launcher_imp: 1 } },
  research: { name: '科研', minRank: 1, steps: [['researchStart', '开始研究蓝图材料效率'], ['researchFinish', '交付材料效率研究'], ['invention', '完成一次发明']], rewards: { research_data: 50, decryptor_stable: 1 } },
  command: { name: '指挥', minRank: 2, steps: [['hire', '雇佣 NPC 护卫'], ['fleet', '编成一支舰队'], ['patrol', '下达一次巡逻指令']], rewards: { rookie_hire_week: 1 } },
} as const;

export type RookieRoute = keyof typeof ROOKIE_ROUTES;
export type RookieActivity = typeof ROOKIE_ROUTES[RookieRoute]['steps'][number][0];

export const LEARNING_EXERCISES = {
  rangeLesson: { name: '新手教程 · 靶场', template: 'clear' },
  firstFight: { name: '新手教程 · 初阵', template: 'clear' },
  courierLesson: { name: '新手教程 · 补给运输', template: 'supply' },
  bounty: { name: '战斗入门 · 清剿练习', template: 'clear' },
  border: { name: '战斗入门 · 巡逻练习', template: 'defend' },
  courier: { name: '贸易入门 · 补给运输', template: 'supply' },
} as const;

export type LearningExercise = keyof typeof LEARNING_EXERCISES;

/** 只认服务器游戏事件推进的教程步骤：教程窗口不显示「我做完了」，客户端的 TutorialEvent 也不能完成 */
export const TUTORIAL_SERVER_KEYS: readonly string[] = ['warp', 'scan', 'probe', 'decode', 'restore'];

export const TUTORIAL_EXERCISES: Readonly<Partial<Record<LearningExercise, string>>> = {
  rangeLesson: 'range',
  firstFight: 'firstFight',
  courierLesson: 'courier',
};

export const MENTOR_RULES = { minDays: 60, minRank: 3, maxPupils: 3 } as const;

export interface RookieProgress {
  route: RookieRoute;
  step: number;
  stepCount: number;
  completed: boolean;
}

export interface MentorLink {
  trainee: boolean;
  characterId: number;
  name: string;
  accepted: boolean;
  milestones: number;
}

export interface LearningView {
  rank: number;
  /** 当前效忠势力的累计贡献，用于展示爵位解锁进度 */
  contribution: number;
  afterTutorial: boolean;
  recommended: RookieRoute[];
  progress: RookieProgress[];
  canMentor: boolean;
  canLearn: boolean;
  mentorMilestones: number;
  mentors: MentorLink[];
  borderAvailableFrom: number | null;
  mentorEligibleFrom: number;
}

export type LearningAction =
  | { kind: 'bounty'; targetId: number }
  | { kind: 'mentorInvite'; name: string }
  | { kind: 'mentorAccept' | 'mentorEnd'; characterId: number };
