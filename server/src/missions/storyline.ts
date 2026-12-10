import type { FactionKey, StoryChapterDef } from '@xj/shared/config/types';
import type { MissionLocation, MissionTier, StoryChapterView, StorylineView } from '@xj/shared/missions/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail, whereIs } from '../asset/assetService';
import type { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import { createItem } from '../db/repos/itemRepo';
import { announceDiscovery, recordExplorationFind } from '../exploration/archive';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import type { MissionService } from './missionService';
import { cloneStationOf, taskById, type TaskRow } from './repo';
import { storyBorderGate, storyLocation, storySurveySystems } from './storyLocations';
import { nearbySystems } from './templates/impls';

interface ProgressRow {
  chapter: number;
  task_index: number;
  branch_choice: string | null;
  earned_title: string | null;
  status: string;
}

interface ChoiceRow {
  chapter: number;
  task_index: number;
  choice: string;
  subfaction_key: string | null;
  standing_gain: number | string;
}

const stationTemplates = new Set(['supply', 'express', 'harvest', 'deliverGoods', 'escort']);
const firstChapterEncounters = new Set(['clear', 'eliminate', 'defend', 'pursue', 'detect', 'retrieve']);
const branchStanding = (tier: number): number => tier / 10;

export class Storyline {
  constructor(
    private readonly game: GameServer,
    private readonly missions: MissionService,
  ) {}

  private chaptersOf(faction: FactionKey) {
    return Object.values(this.game.pack.storylines).filter((c) => c.faction === faction).sort((a, b) => a.chapter - b.chapter);
  }

  private async rows(q: Queryable, charId: number, faction: FactionKey): Promise<ProgressRow[]> {
    return q.query<ProgressRow>('select * from story_progress where character_id = $1 and faction_key = $2', [charId, faction]);
  }

  private async choices(q: Queryable, charId: number, faction: FactionKey): Promise<ChoiceRow[]> {
    return q.query<ChoiceRow>(
      'select chapter, task_index, choice, subfaction_key, standing_gain from story_branch_choice where character_id = $1 and faction_key = $2 order by chapter, task_index',
      [charId, faction],
    );
  }

  private async stepTask(q: Queryable, charId: number, key: string, index: number, status: 'active' | 'completed'): Promise<TaskRow | null> {
    const [row] = await q.query<{ id: number }>(
      'select id from task_instance where character_id = $1 and story_key = $2 and story_index = $3 and status = $4 order by id desc limit 1',
      [charId, key, index, status],
    );
    return row ? taskById(q, Number(row.id)) : null;
  }

  async view(q: Queryable, charId: number, faction?: FactionKey): Promise<StorylineView> {
    const f = faction ?? ((await factionOf(this.game).loyaltyOf(charId, q)) as FactionKey);
    const rank = await factionOf(this.game).rankOf(charId, q);
    const rows = await this.rows(q, charId, f);
    const choices = await this.choices(q, charId, f);
    const definitions = this.chaptersOf(f);
    const chapters: StoryChapterView[] = [];
    for (const c of definitions) {
      const progress = rows.find((x) => x.chapter === c.chapter);
      const status = progress?.status === 'done' ? 'done' : progress ? 'active' : c.later ? 'later' : rank >= c.unlockRank ? 'available' : 'locked';
      const index = progress?.task_index ?? 0;
      const task = status === 'active' ? c.tasks[index] : undefined;
      const history = choices.filter((x) => x.chapter === c.chapter);
      const pending = task?.branch?.length && !history.some((x) => x.task_index === task.index);
      const active = task ? await this.stepTask(q, charId, c.key, index, 'active') : null;
      chapters.push({
        chapter: c.chapter, title: c.title, unlockRank: c.unlockRank, status, index, total: c.tasks.length,
        branchChoice: progress?.branch_choice ?? null, titleReward: c.titleReward, earnedTitle: progress?.earned_title ?? (status === 'done' ? c.titleReward : undefined),
        agent: c.agent, bonusItems: c.bonusItems,
        current: task ? { goal: task.goal, line: task.line } : undefined,
        retryable: !!task && !pending && !active,
        branch: pending ? {
          taskIndex: task!.index,
          options: task!.branch!.map((option) => ({ key: option.key, text: option.text, title: option.title, standing: branchStanding(task!.tier ?? c.unlockRank) })),
        } : undefined,
        choices: history.map((row) => {
          const options = row.task_index === 0 ? c.tasks.flatMap((t) => t.branch ?? []) : c.tasks[row.task_index - 1]?.branch;
          return { taskIndex: row.task_index, key: row.choice, text: options?.find((x) => x.key === row.choice)?.text ?? row.choice, standing: Number(row.standing_gain) };
        }),
      });
    }
    const standings = new Map<string, number>();
    for (const c of choices) {
      if (c.subfaction_key && Number(c.standing_gain) > 0) standings.set(c.subfaction_key, Math.min(10, (standings.get(c.subfaction_key) ?? 0) + Number(c.standing_gain)));
    }
    const options = definitions.flatMap((c) => c.tasks.flatMap((task) => task.branch ?? []));
    return { faction: f, chapters, standings: [...standings].map(([key, value]) => ({ key, name: options.find((o) => o.key === key)?.recipient ?? key, value })) };
  }

  /** 开始章节，或重试已经失败的当前关。 */
  async start(q: Queryable, fx: Effects, charId: number, chapter: number, now: number): Promise<TaskRow> {
    const faction = await factionOf(this.game).loyaltyOf(charId, q);
    if (!faction) bail('NO_PERMISSION', { reason: 'freeman' });
    const v = await this.view(q, charId, faction!);
    const ch = v.chapters.find((c) => c.chapter === chapter);
    if (ch?.status === 'active' && ch.retryable) {
      const previous = ch.index > 0 ? await this.stepTask(q, charId, faction + '_' + chapter, ch.index - 1, 'completed') : null;
      return this.createTask(q, fx, charId, faction!, chapter, ch.index, now, previous ?? undefined);
    }
    if (!ch || ch.status !== 'available') bail('INVALID_INPUT', { field: 'chapter', status: ch?.status ?? null });
    if (v.chapters.some((c) => c.status === 'active')) bail('INVALID_INPUT', { reason: 'storyActive' });
    await q.query(
      "insert into story_progress (character_id, faction_key, chapter, task_index, status, updated_at) values ($1,$2,$3,0,'active',$4)",
      [charId, faction, chapter, now],
    );
    return this.createTask(q, fx, charId, faction!, chapter, 0, now);
  }

  private async lastLocation(q: Queryable, charId: number, previous: TaskRow): Promise<MissionLocation | undefined> {
    const signalId = previous.params.signalId;
    if (signalId != null) {
      const [signal] = await q.query<{ system_id: number; pos_x: number; pos_y: number; pos_z: number }>(
        'select system_id, pos_x, pos_y, pos_z from signal where id = $1 and owner_character_id = $2', [signalId, charId],
      );
      if (signal) return { systemId: Number(signal.system_id), pos: { x: Number(signal.pos_x), y: Number(signal.pos_y), z: Number(signal.pos_z) } };
    }
    const location = previous.location as MissionLocation | null;
    if (!location) return undefined;
    return { systemId: location.systemId, pos: location.pos ?? (previous.progress.sitePos as MissionLocation['pos']) };
  }

  private async createTask(q: Queryable, fx: Effects, charId: number, faction: FactionKey, chapter: number, index: number, now: number, previous?: TaskRow): Promise<TaskRow> {
    const def = this.game.pack.storylines[faction + '_' + chapter];
    const task = def.tasks[index];
    const tier = (task.tier ?? def.unlockRank) as MissionTier;
    const params: Record<string, unknown> = { ...(task.params ?? {}), advancedStory: chapter >= 2 };
    const history = (await this.choices(q, charId, faction)).filter((row) => row.chapter === chapter && row.task_index > 0 && row.task_index <= task.index);
    const selected = history.at(-1);
    const option = selected && def.tasks[selected.task_index - 1]?.branch?.find((entry) => entry.key === selected.choice);
    const onBranch = !!option && (selected!.task_index === task.index || params.followBranch === true);
    if (onBranch && option.recipient) {
      params.recipient = option.recipient;
      if (task.template === 'defend' || task.template === 'escort') params.targetName = option.recipient + ' · ' + String(params.targetName ?? task.goal);
    }
    const variant = onBranch ? def.tasks[selected!.task_index - 1].branch!.indexOf(option) : 0;
    const map = this.game.map;
    const escort = task.template === 'escort';
    const targetPlace = escort && typeof params.destination === 'string' ? params.destination : task.location;
    const rival = typeof params.rival === 'string' ? params.rival as FactionKey : undefined;
    const agentStation = storyLocation(map, faction, def.agentLocation ?? 'newbie', 0, true, rival)?.stationId ?? await cloneStationOf(q, charId);
    const transport = task.template === 'supply' || task.template === 'express';
    const authoredTransport = transport && typeof params.from === 'string' && typeof params.cargoName === 'string';
    const authoredEscort = chapter === 1 && escort && typeof params.destination === 'string'
      && typeof params.convoy === 'number' && params.convoy > 0 && typeof params.ambushes === 'number';
    let location = chapter >= 2 || authoredTransport || authoredEscort || firstChapterEncounters.has(task.template)
      ? storyLocation(map, faction, targetPlace, index + Math.max(0, variant), stationTemplates.has(task.template) || params.handover === true, rival) : undefined;
    if (previous && (task.continueAt || params.fromPreviousSignal === true)) {
      const last = await this.lastLocation(q, charId, previous);
      if (last && escort && task.continueAt) {
        const stations = map.systems[last.systemId]?.stationIds;
        if (stations?.length) location = { systemId: last.systemId, stationId: stations[index % stations.length] };
      } else if (last && !stationTemplates.has(task.template)) {
        location = !last.pos && targetPlace === 'borderGate'
          ? storyBorderGate(map, faction, last.systemId, rival) ?? last
          : last;
      }
    }
    if (!task.continueAt && params.revealOnly === true && chapter === 1 && typeof previous?.location?.systemId === 'number') {
      location = { systemId: previous.location.systemId };
    }
    if (chapter === 1 && task.template === 'survey' && params.area === 'newbieAdjacent' && typeof params.systems === 'number') {
      const count = params.systems;
      const homeSystem = map.stations[agentStation].systemId;
      params.systemIds = nearbySystems(map, homeSystem, count, true)
        .filter((entry) => entry.hops > 0 && map.systems[entry.id].faction === faction)
        .slice(0, count)
        .map((entry) => entry.id);
    } else if (chapter >= 2 && task.template === 'survey' && location) {
      params.systemIds = storySurveySystems(map, faction, location.systemId, Number(params.systems), rival, Array.isArray(params.route) ? params.route as string[] : undefined);
    }
    if (location && (authoredTransport || authoredEscort || chapter >= 2 && (escort || transport))) {
      const originPlace = String(params.from ?? (escort ? task.location : def.agentLocation ?? 'newbie'));
      // 剧本连续在同一地点补给、会合时，船队从上一任务实际交付的空间站出发。
      const previousStationId = authoredEscort && params.from == null && def.tasks[index - 1]?.location === originPlace
        ? previous?.location?.stationId : undefined;
      const previousStation = typeof previousStationId === 'number' ? map.stations[previousStationId] : undefined;
      const origin = previousStation ? { systemId: previousStation.systemId, stationId: previousStation.id }
        : storyLocation(map, faction, originPlace, index, true, rival) ?? storyLocation(map, faction, originPlace, index, false, rival);
      location = { ...location, originSystemId: origin?.systemId, originStationId: origin?.stationId };
      if (authoredEscort && origin) params.storyEscort = true;
    }
    if (params.carryFromPrevious === true) {
      const prior = await q.query<{ progress: Record<string, unknown> }>(
        "select progress from task_instance where character_id = $1 and story_key = $2 and story_index < $3 and status = 'completed' and progress ? 'storyRecordId' order by story_index desc limit $4",
        [charId, def.key, index, Number(params.carryCount ?? 1)],
      );
      params.cargoItemIds = prior.map((record) => Number(record.progress.storyRecordId));
    }
    const row = await this.missions.createTask(q, {
      charId, template: task.template, tier, source: 'story', agent: null, stationId: agentStation, now, faction,
      rng: (() => {
        let seed = (charId * 131 + chapter * 17 + index * 7) % 2147483647 || 1;
        return () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
      })(),
      story: { key: def.key, index, params, location }, status: 'offered',
    });
    row.params = {
      ...row.params,
      title: def.title + '（' + (index + 1) + '/' + def.tasks.length + '）：' + task.goal,
      line: task.line, agentName: def.agent,
    };
    await q.query('update task_instance set params = $2::jsonb where id = $1', [row.id, JSON.stringify(row.params)]);
    await this.missions.activateIn(q, fx, row, now, false);
    this.missions.notifyChanged(fx, charId);
    return row;
  }

  private async grantChapter(q: Queryable, fx: Effects, t: TaskRow, def: StoryChapterDef, title: string, now: number): Promise<void> {
    const stationId = Number(t.location?.stationId ?? await cloneStationOf(q, t.character_id));
    for (const item of def.bonusItems ?? []) {
      await createItem(q, { ...item, ownerId: t.character_id, locationType: 'hangar', locationId: stationId }, 'MISSION', now);
      const systemId = this.game.map.stations[stationId]?.systemId;
      if (await recordExplorationFind(q, t.character_id, item.typeKey, item.quantity, 'story:' + def.faction + ':' + def.chapter, now, systemId)) {
        fx.after(() => void announceDiscovery(this.game, t.character_id, '织网档案'));
      }
    }
    fx.push(t.character_id, 'inventory', 'missions', 'exploration');
    fx.note(t.character_id, 'important', '故事线「' + def.title + '」完成，获得称号「' + title + '」');
  }

  async assertBranchChosen(q: Queryable, t: TaskRow): Promise<void> {
    const def = t.story_key && this.game.pack.storylines[t.story_key];
    if (!def || t.story_index == null || !def.tasks[t.story_index]?.branch?.length) return;
    const [choice] = await q.query(
      'select choice from story_branch_choice where character_id = $1 and faction_key = $2 and chapter = $3 and task_index = $4',
      [t.character_id, def.faction, def.chapter, t.story_index + 1],
    );
    if (!choice) bail('INVALID_INPUT', { reason: 'storyBranchRequired' });
  }

  async closeSignals(q: Queryable, fx: Effects, t: TaskRow): Promise<void> {
    const ids = ((t.params.signalIds as number[] | undefined) ?? [Number(t.params.signalId)]).filter((id) => Number.isSafeInteger(id) && id > 0);
    if (!ids.length) return;
    await q.query('delete from signal where owner_character_id = $1 and id = any($2::bigint[])', [t.character_id, ids]);
    fx.after(async () => {
      const { explorationOf } = await import('../exploration/index');
      explorationOf(this.game).closeMissionSignals(t.character_id, Number(t.location?.systemId), ids);
    });
  }

  async onTaskDone(q: Queryable, fx: Effects, t: TaskRow, now: number): Promise<void> {
    if (!t.story_key || t.story_index == null) return;
    const def = this.game.pack.storylines[t.story_key];
    if (!def) return;
    const [progress] = await q.query<ProgressRow>(
      "select * from story_progress where character_id = $1 and faction_key = $2 and chapter = $3 and status = 'active' for update",
      [t.character_id, def.faction, def.chapter],
    );
    if (!progress || progress.task_index !== t.story_index) return;
    const task = def.tasks[t.story_index];
    const last = t.params.signalId != null ? await this.lastLocation(q, t.character_id, t) : null;
    if (last?.pos) {
      t.progress = { ...t.progress, sitePos: last.pos };
      await q.query('update task_instance set progress = $2::jsonb where id = $1', [t.id, JSON.stringify(t.progress)]);
    }
    if (def.chapter > 1 && ((task.template === 'retrieve' && !t.params.storyHandover) || (task.template === 'detect' && Number(t.params.signalCount) > 1))) {
      const position = await whereIs(q, t.character_id);
      const cargo = position.ship && position.docked == null ? position.ship : null;
      const record = await createItem(q, {
        typeKey: 'mission_story_record', quantity: 1, bound: true, ownerId: t.character_id,
        locationType: cargo ? 'cargo' : 'hangar',
        locationId: cargo?.id ?? position.docked ?? await cloneStationOf(q, t.character_id),
      }, 'MISSION_CARGO', now);
      await q.query('update task_instance set progress = $2::jsonb where id = $1', [t.id, JSON.stringify({ ...t.progress, storyRecordId: Number(record.id) })]);
    }
    if (task.template === 'deploy' && t.params.storyDeploy) {
      const pos = (t.location?.pos ?? t.progress.sitePos) as MissionLocation['pos'];
      const systemId = Number(t.location?.systemId);
      if (pos) fx.after(() => {
        const sys = this.game.universe.systems.get(systemId);
        if (sys) sys.addBeacon(String(t.params.kitName ?? '已部署的通信信标'), 'mission_site', pos, -t.id).privateTo = t.character_id;
      });
    }
    if (task.branch?.length) {
      await q.query(
        'update story_branch_choice set standing_gain = $5, completed_at = $6 where character_id = $1 and faction_key = $2 and chapter = $3 and task_index = $4 and completed_at is null',
        [t.character_id, def.faction, def.chapter, task.index, branchStanding(t.tier), now],
      );
    }
    const ref = [t.character_id, def.faction, def.chapter];
    const next = t.story_index + 1;
    if (next < def.tasks.length) {
      await q.query('update story_progress set task_index = $4, updated_at = $5 where character_id = $1 and faction_key = $2 and chapter = $3', [...ref, next, now]);
      if (!def.tasks[next].branch?.length) await this.createTask(q, fx, t.character_id, def.faction, def.chapter, next, now, t);
      await this.closeSignals(q, fx, t);
      return;
    }
    const choices = (await this.choices(q, t.character_id, def.faction)).filter((row) => row.chapter === def.chapter && row.task_index > 0);
    const lastTitle = choices.map((row) => def.tasks[row.task_index - 1]?.branch?.find((entry) => entry.key === row.choice)?.title).filter(Boolean).at(-1);
    const title = lastTitle ?? def.titleReward;
    await q.query(
      "update story_progress set task_index = $4, status = 'done', completed_at = $5, updated_at = $5, earned_title = $6 where character_id = $1 and faction_key = $2 and chapter = $3",
      [...ref, next, now, title],
    );
    await this.grantChapter(q, fx, t, def, title, now);
    await this.closeSignals(q, fx, t);
  }

  async branch(q: Queryable, fx: Effects, charId: number, faction: FactionKey, chapter: number, choice: string, now: number, taskIndex?: number): Promise<null | Fail> {
    if (await factionOf(this.game).loyaltyOf(charId, q) !== faction) bail('NO_PERMISSION');
    const def = this.game.pack.storylines[faction + '_' + chapter];
    const ref = [charId, faction, chapter];
    const [progress] = await q.query<ProgressRow>(
      "select * from story_progress where character_id = $1 and faction_key = $2 and chapter = $3 and status = 'active' for update",
      ref,
    );
    if (!def || !progress) bail('INVALID_INPUT', { field: 'chapter' });
    const index = progress!.task_index;
    const task = def.tasks[index];
    if (taskIndex != null && taskIndex !== task?.index) bail('INVALID_INPUT', { field: 'taskIndex' });
    const option = task?.branch?.find((b) => b.key === choice);
    if (!option) bail('INVALID_INPUT', { field: 'choice' });
    const [selected] = await q.query<{ choice: string }>(
      'select choice from story_branch_choice where character_id = $1 and faction_key = $2 and chapter = $3 and task_index = $4', [...ref, task.index],
    );
    if (selected) {
      if (selected.choice !== choice) bail('INVALID_INPUT', { reason: 'storyBranchAlreadyChosen' });
      return null;
    }
    await q.query(
      'insert into story_branch_choice (character_id, faction_key, chapter, task_index, choice, chosen_at, subfaction_key) values ($1,$2,$3,$4,$5,$6,$5)',
      [...ref, task.index, choice, now],
    );
    await q.query('update story_progress set branch_choice = $4, updated_at = $5 where character_id = $1 and faction_key = $2 and chapter = $3', [...ref, choice, now]);
    const active = await this.stepTask(q, charId, def.key, index, 'active');
    if (!active) {
      const previous = index > 0 ? await this.stepTask(q, charId, def.key, index - 1, 'completed') : null;
      await this.createTask(q, fx, charId, faction, chapter, index, now, previous ?? undefined);
    }
    this.missions.notifyChanged(fx, charId);
    return null;
  }
}
