import type { MissionLocation, MissionStepView, MissionTemplateKey, MissionTier } from '@xj/shared/missions/types';
import type { Queryable } from '../../db/db';
import type { GameServer } from '../../game';
import type { TaskRow } from '../repo';

/** 生成任务时的上下文 */
export interface TemplateCreateCtx {
  game: GameServer;
  q: Queryable;
  charId: number;
  template: MissionTemplateKey;
  tier: MissionTier;
  /** 代理人所在空间站（每日委托、故事线为角色当前或克隆空间站） */
  stationId: number;
  systemId: number;
  rng: () => number;
  /** 故事线任务的参数（任务 12） */
  storyParams?: Record<string, unknown>;
  storyLocation?: MissionLocation;
}

export interface TemplateCreated {
  params: Record<string, unknown>;
  location: MissionLocation | null;
  /** 任务名“动作：对象”里的对象 */
  target: string;
  /** 押金（运输类） */
  deposit?: number;
}

/**
 * 一种任务模板的实现（任务 12 按《NPC 与任务清单》4.3 逐个补）。任务 9 只用 create / steps；
 * onAccept、onEvent、onDeliver 返回 'complete' / 'fail:<原因>' / 进度补丁，由任务核心统一落库和发奖励。
 */
export interface TemplateImpl {
  create(ctx: TemplateCreateCtx): Promise<TemplateCreated> | TemplateCreated;
  /** 步骤显示（按 progress 算 done 和计数） */
  steps(t: TaskRow, texts: string[]): MissionStepView[];
  onAccept?(game: GameServer, q: Queryable, t: TaskRow): Promise<Partial<Pick<TaskRow, 'progress' | 'location' | 'params'>> | void>;
  /** 在空间站点“交付”（运输、采集交付、交付制造品） */
  onDeliver?(game: GameServer, q: Queryable, t: TaskRow): Promise<TemplateOutcome>;
  /** 任务结束（完成、失败、放弃）时清理任务地点、货箱等 */
  onEnd?(game: GameServer, t: TaskRow): Promise<void> | void;
}

export type TemplateOutcome =
  | { result: 'progress'; progress: Record<string, unknown>; step?: number }
  | { result: 'complete'; progress?: Record<string, unknown> }
  | { result: 'fail'; reason: string }
  | { result: 'none'; code?: string };

/** 默认实现：地点 = 代理人所在星系，步骤按 progress.step 勾选（任务 12 之前所有模板都用它） */
export const DEFAULT_TEMPLATE: TemplateImpl = {
  create(ctx) {
    const targets = ctx.game.pack.missionTemplates[ctx.template]?.targets ?? [];
    return {
      params: {},
      location: { systemId: ctx.systemId, stationId: ctx.stationId },
      target: targets.length ? targets[Math.floor(ctx.rng() * targets.length)] : ctx.game.pack.missionTemplates[ctx.template]?.key ?? ctx.template,
    };
  },
  steps(t, texts) {
    return texts.map((text, i) => ({ text, done: i < t.step }));
  },
};

/** 任务 12 在这里登记各模板 */
export const TEMPLATE_IMPLS: Partial<Record<MissionTemplateKey, TemplateImpl>> = {};

export const implOf = (key: string): TemplateImpl => TEMPLATE_IMPLS[key as MissionTemplateKey] ?? DEFAULT_TEMPLATE;
