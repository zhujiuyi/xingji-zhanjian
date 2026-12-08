import type { FactionKey } from '@xj/shared/config/types';
import type { MissionTier, StoryChapterView, StorylineView } from '@xj/shared/missions/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail } from '../asset/assetService';
import type { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import type { MissionService } from './missionService';
import { cloneStationOf, type TaskRow } from './repo';

interface ProgressRow {
  character_id: number;
  faction_key: string;
  chapter: number;
  task_index: number;
  branch_choice: string | null;
  status: string;
  completed_at: number | null;
}

/**
 * 势力故事线（M4 任务 12；《NPC 与任务清单》第 5 章、《故事线任务脚本》）：每章 5～8 个任务按顺序串起来，
 * 前一个完成后下一个自动出现在任务追踪器里；故事线任务没有时限、不会超时失败；最后一个完成时给章节称号。
 * 第 1 章的探索类任务（侦测、取回、勘测）M4a 用“前往目标星系并停留”代替（simplified）。
 */
export class Storyline {
  constructor(
    private readonly game: GameServer,
    private readonly missions: MissionService,
  ) {}

  private chaptersOf(faction: FactionKey) {
    return Object.values(this.game.pack.storylines)
      .filter((c) => c.faction === faction)
      .sort((a, b) => a.chapter - b.chapter);
  }

  private async rows(q: Queryable, charId: number, faction: string): Promise<ProgressRow[]> {
    return q.query<ProgressRow>(`select * from story_progress where character_id = $1 and faction_key = $2`, [charId, faction]);
  }

  async view(q: Queryable, charId: number, faction?: FactionKey): Promise<StorylineView> {
    const f = faction ?? ((await factionOf(this.game).loyaltyOf(charId, q)) as FactionKey);
    const rank = await factionOf(this.game).rankOf(charId, q);
    const rows = await this.rows(q, charId, f);
    const chapters: StoryChapterView[] = this.chaptersOf(f).map((c) => {
      const r = rows.find((x) => x.chapter === c.chapter);
      const status: StoryChapterView['status'] = c.later ? 'later' : r?.status === 'done' ? 'done' : r ? 'active' : rank >= c.unlockRank ? 'available' : 'locked';
      return { chapter: c.chapter, title: c.title, unlockRank: c.unlockRank, status, index: r?.task_index ?? 0, total: c.tasks.length, branchChoice: r?.branch_choice ?? null, titleReward: c.titleReward };
    });
    return { faction: f, chapters };
  }

  /** 开始一章：第一个任务直接进入进行中 */
  async start(q: Queryable, fx: Effects, charId: number, chapter: number, now: number): Promise<TaskRow> {
    const faction = (await factionOf(this.game).loyaltyOf(charId, q)) as FactionKey | null;
    if (!faction) bail('NO_PERMISSION', { reason: 'freeman' });
    const v = await this.view(q, charId, faction!);
    const ch = v.chapters.find((c) => c.chapter === chapter);
    if (!ch || ch.status !== 'available') bail('INVALID_INPUT', { field: 'chapter', status: ch?.status ?? null });
    if (v.chapters.some((c) => c.status === 'active')) bail('INVALID_INPUT', { reason: 'storyActive' });
    await q.query(`insert into story_progress (character_id, faction_key, chapter, task_index, status, updated_at) values ($1, $2, $3, 0, 'active', $4)`, [
      charId,
      faction,
      chapter,
      now,
    ]);
    return this.createTask(q, fx, charId, faction!, chapter, 0, now);
  }

  private async createTask(q: Queryable, fx: Effects, charId: number, faction: FactionKey, chapter: number, index: number, now: number): Promise<TaskRow> {
    const def = this.game.pack.storylines[`${faction}_${chapter}`];
    const task = def.tasks[index];
    const stationId = await cloneStationOf(q, charId);
    const params = { ...(task.params ?? {}), ...(task.simplified ? { stayS: task.simplifiedStayS ?? 30 } : {}) };
    const t = await this.missions.createTask(q, {
      charId,
      template: task.simplified ? 'escort' : task.template,
      tier: Math.min(5, Math.max(1, def.unlockRank)) as MissionTier,
      source: 'story',
      agent: null,
      stationId,
      rng: () => ((charId * 131 + chapter * 17 + index * 7) % 997) / 997,
      now,
      faction,
      story: { key: def.key, index, params },
      status: 'offered',
    });
    // 故事线任务：标题、步骤用脚本里的目标；简化目标改为“前往并停留”
    t.params = {
      ...t.params,
      baseTemplate: task.simplified ? 'story_stay' : task.template,
      title: `${def.title}（${index + 1}/${def.tasks.length}）：${task.simplified ? (task.simplifiedGoal ?? task.goal) : task.goal}`,
      steps: task.simplified ? [`前往${this.game.map.systems[t.location?.systemId as number]?.name ?? '目标星系'}`, `在那里停留 ${params.stayS} 秒（简化目标，探索开放后换成正式目标）`] : t.params.steps,
      line: task.line,
      agentName: def.agent,
    };
    await q.query(`update task_instance set params = $2::jsonb where id = $1`, [t.id, JSON.stringify(t.params)]);
    await this.missions.activateIn(q, fx, t, now, false);
    return t;
  }

  /** 故事线任务完成：推进到下一个，或整章完成（称号） */
  async onTaskDone(q: Queryable, fx: Effects, t: TaskRow, now: number): Promise<void> {
    if (!t.story_key || t.story_index == null) return;
    const def = this.game.pack.storylines[t.story_key];
    if (!def) return;
    const next = t.story_index + 1;
    if (next < def.tasks.length) {
      await q.query(`update story_progress set task_index = $4, updated_at = $5 where character_id = $1 and faction_key = $2 and chapter = $3`, [
        t.character_id,
        def.faction,
        def.chapter,
        next,
        now,
      ]);
      await this.createTask(q, fx, t.character_id, def.faction, def.chapter, next, now);
      return;
    }
    await q.query(`update story_progress set task_index = $4, status = 'done', completed_at = $5, updated_at = $5 where character_id = $1 and faction_key = $2 and chapter = $3`, [
      t.character_id,
      def.faction,
      def.chapter,
      def.tasks.length,
      now,
    ]);
    fx.note(t.character_id, 'important', `故事线「${def.title}」完成，获得称号「${def.titleReward}」`);
  }

  async branch(q: Queryable, charId: number, faction: FactionKey, chapter: number, choice: string, now: number): Promise<null | Fail> {
    const def = this.game.pack.storylines[`${faction}_${chapter}`];
    const ok = def?.tasks.some((t) => t.branch?.some((b) => b.key === choice));
    if (!ok) bail('INVALID_INPUT', { field: 'choice' });
    await q.query(`update story_progress set branch_choice = $4, updated_at = $5 where character_id = $1 and faction_key = $2 and chapter = $3`, [charId, faction, chapter, choice, now]);
    return null;
  }
}
