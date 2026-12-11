import { MENTOR_RULES, ROOKIE_ROUTES, type LearningAction, type LearningView, type MentorLink, type RookieRoute } from '@xj/shared/missions/learning';
import type { Fail } from '@xj/shared/protocol/errors';
import { AssetError, bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { addBalance, balanceOf } from '../db/repos/walletRepo';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { skillsOf } from '../skills/index';
import { OPENED_AT_KEY } from '../skills/skillService';
import { periodic } from './repo';
import { recordRookieActivity, routesOf } from './rookieRoutes';

const DAY_MS = 86_400_000;
const MENTOR_LEVELS = ['citizen', 'esquire', 'baron'] as const;
const MENTOR_SHIPS = ['cruiser', 'battleship'] as const;
type Milestone = (typeof MENTOR_LEVELS)[number] | (typeof MENTOR_SHIPS)[number];

const affinity: Record<RookieRoute, string> = { combat: 'gunnery', industry: 'manufacturing', trade: 'trade', exploration: 'astrometrics', research: 'research', command: 'tactical_command' };
const byBackground: Record<string, RookieRoute[]> = {
  military: ['combat', 'command', 'exploration'], artisan: ['industry', 'research', 'trade'], wanderer: ['exploration', 'trade', 'industry'],
};
interface LinkRow { mentor_id: number; student_id: number; accepted_at: number | null; initial_rank: number | null }

export async function mentoredMissionMultiplier(game: GameServer, q: Queryable, studentId: number): Promise<number> {
  const group = game.universe.playerGroupOf?.(studentId);
  if (group == null) return 1;
  const [mentor] = await q.query<{ mentor_id: number }>(`select mentor_id from mentor_relation where student_id=$1 and accepted_at is not null`, [studentId]);
  if (!mentor || game.universe.playerGroupOf?.(mentor.mentor_id) !== group) return 1;
  const pilots = await q.query<{ system_id: number }>(`select system_id from ship where pilot_character_id=any($1::bigint[])`, [[studentId, mentor.mentor_id]]);
  return pilots.length === 2 && pilots[0].system_id === pilots[1].system_id ? 1.2 : 1;
}

export class LearningService {
  constructor(private readonly game: GameServer) {}

  async view(charId: number): Promise<LearningView> {
    const q = this.game.db;
    const { age, background, createdAt } = await this.character(q, charId);
    const rank = await factionOf(this.game).rankOf(charId, q);
    const levels = await skillsOf(this.game).levels(charId);
    const tutorial = await periodic(q, charId, 'tutorial');
    const group = byBackground[background] ?? [];
    const score = (route: RookieRoute) => (group.includes(route) ? 2 : 0) + (levels[affinity[route]] ?? 0);
    const recommended = (Object.keys(ROOKIE_ROUTES) as RookieRoute[]).sort((a, b) => score(b) - score(a)).slice(0, 3);
    const rows = await q.query<LinkRow & { name: string; milestones: number }>(`select r.*, c.name,
      (select count(*)::int from mentor_milestone m where m.mentor_id=r.mentor_id and m.student_id=r.student_id) as milestones
      from mentor_relation r join character c on c.id=case when r.student_id=$1 then r.mentor_id else r.student_id end
      where r.student_id=$1 or r.mentor_id=$1 order by r.invited_at`, [charId]);
    const [achievements] = await q.query<{ total: number }>(`select count(*)::int as total from mentor_milestone where mentor_id=$1`, [charId]);
    const [opened] = await q.query<{ value: number }>(`select value from server_state where key=$1`, [OPENED_AT_KEY]);
    const mentors: MentorLink[] = rows.map((row) => ({ trainee: row.mentor_id === charId,
      characterId: row.mentor_id === charId ? row.student_id : row.mentor_id, name: row.name, accepted: row.accepted_at != null, milestones: row.milestones }));
    const contribution = (await factionOf(this.game).contributionOf(charId, q)).cumulative;
    return { rank, contribution, recommended, afterTutorial: tutorial?.data.done === true, progress: await routesOf(q, charId), mentors,
      canMentor: age >= MENTOR_RULES.minDays && rank >= MENTOR_RULES.minRank, canLearn: age < this.game.pack.security.rookieDays,
      mentorMilestones: achievements.total, mentorEligibleFrom: createdAt + MENTOR_RULES.minDays * DAY_MS,
      borderAvailableFrom: opened ? Number(opened.value) + (this.game.pack.strategyAi.borderCampaign.firstCampaignDay - 1) * DAY_MS : null };
  }

  private async character(q: Queryable, charId: number): Promise<{ age: number; background: string; createdAt: number }> {
    const [row] = await q.query<{ created_at: number; background: string }>(`select created_at,background from character where id=$1`, [charId]);
    if (!row) return bail('NO_PERMISSION');
    return { age: (this.game.now() - row.created_at) / DAY_MS, background: row.background, createdAt: row.created_at };
  }

  async act(charId: number, action: LearningAction): Promise<Fail | LearningView> {
    try {
      const changed = await this.game.db.tx(async (q) => {
        if (action?.kind === 'bounty') {
          if (!Number.isSafeInteger(action.targetId) || action.targetId <= 0 || action.targetId === charId
            || await balanceOf(q, 'bounty', action.targetId) <= 0) return bail('INVALID_INPUT', { reason: 'rookieBounty' });
          if (!await recordRookieActivity(this.game, q, charId, 'bounty', `player:${action.targetId}`)) return bail('INVALID_INPUT', { reason: 'rookieBountyStep' });
          return [charId];
        }

        if (action?.kind === 'mentorInvite') {
          const name = typeof action.name === 'string' ? action.name.trim() : '';
          const [target] = await q.query<{ id: number }>(`select id from character where name=$1`, [name]);
          if (!target || target.id === charId) return bail('INVALID_INPUT', { reason: 'mentorTarget' });
          await q.query(`select id from character where id=any($1::bigint[]) order by id for update`, [[charId, target.id]]);
          if ((await this.character(q, charId)).age < MENTOR_RULES.minDays || await factionOf(this.game).rankOf(charId, q) < MENTOR_RULES.minRank) {
            return bail('NO_PERMISSION', { reason: 'mentorRank' });
          }
          if ((await this.character(q, target.id)).age >= this.game.pack.security.rookieDays) return bail('NO_PERMISSION', { reason: 'mentorAge' });
          const [pupils] = await q.query<{ total: number }>(`select count(*)::int as total from mentor_relation where mentor_id=$1`, [charId]);
          if (pupils.total >= MENTOR_RULES.maxPupils) return bail('INVALID_INPUT', { reason: 'mentorLimit' });
          const [added] = await q.query(`insert into mentor_relation (mentor_id,student_id,invited_at) values ($1,$2,$3) on conflict do nothing returning student_id`,
            [charId, target.id, this.game.now()]);
          if (!added) return bail('ALREADY_TAKEN', { reason: 'mentorExisting' });
          return [charId, target.id];
        }

        if (action?.kind !== 'mentorAccept' && action?.kind !== 'mentorEnd') return bail('INVALID_INPUT');
        const other = action.characterId;
        if (!Number.isSafeInteger(other) || other <= 0) return bail('INVALID_INPUT');
        const [link] = await q.query<LinkRow>(`select * from mentor_relation
          where (student_id=$1 and mentor_id=$2) or (student_id=$2 and mentor_id=$1) for update`, [charId, other]);
        if (!link) return bail('INVALID_INPUT', { reason: 'mentorMissing' });
        if (action.kind === 'mentorEnd') {
          await q.query(`delete from mentor_relation where student_id=$1`, [link.student_id]);
        } else {
          if (link.student_id !== charId) return bail('NO_PERMISSION');
          if ((await this.character(q, charId)).age >= this.game.pack.security.rookieDays) return bail('NO_PERMISSION', { reason: 'mentorAge' });
          if (link.accepted_at == null) await q.query(`update mentor_relation set accepted_at=$2,initial_rank=$3 where student_id=$1`,
            [charId, this.game.now(), await factionOf(this.game).rankOf(charId, q)]);
        }
        return [charId, other];
      });
      for (const id of changed) this.game.push(id, ['missions', 'inventory']);
      if (action.kind === 'mentorInvite' && changed[1] != null) this.game.notify(changed[1], 'important', '收到导师邀请，可在任务窗口的“入门与导师”接受。');
      return this.view(charId);
    } catch (error) {
      if (error instanceof AssetError) return error.fail;
      throw error;
    }
  }

  rank(charId: number, rank: number): Promise<void> {
    return this.reward(charId, MENTOR_LEVELS.slice(0, rank));
  }

  ship(charId: number, shipType: string): Promise<void> {
    const kind = this.game.pack.ships[shipType]?.class;
    return kind === 'cruiser' || kind === 'battleship' ? this.reward(charId, [kind]) : Promise.resolve();
  }

  private async reward(charId: number, milestones: readonly Milestone[]): Promise<void> {
    if (!milestones.length) return;
    const result = await this.game.db.tx(async (q) => {
      const [link] = await q.query<LinkRow>(`select * from mentor_relation where student_id=$1 and accepted_at is not null for update`, [charId]);
      if (!link) return null;
      let count = 0;
      const now = this.game.now();
      for (const kind of milestones) {
        const rank = MENTOR_LEVELS.findIndex((key) => key === kind) + 1;
        if (rank > 0 && rank <= (link.initial_rank ?? 0)) continue;
        const [claim] = await q.query(`insert into mentor_milestone(mentor_id,student_id,milestone,reached_at) values ($1,$2,$3,$4)
          on conflict do nothing returning milestone`, [link.mentor_id, charId, kind, now]);
        if (!claim) continue;
        const ref = { type: 'mentor', id: charId };
        await addBalance(q, 'character', link.mentor_id, 150_000, 'F02', ref, now);
        await factionOf(this.game).grantContribution(q, link.mentor_id, 100, 'mission', ref);
        await skillsOf(this.game).grantPoints(q, charId, 5_000, 'mentor', ref);
        count++;
      }
      return count ? { mentorId: link.mentor_id, count } : null;
    });
    if (!result) return;
    this.game.push(charId, ['missions', 'skills']);
    this.game.push(result.mentorId, ['missions', 'wallet', 'faction']);
    this.game.notify(charId, 'important', `导师里程碑达成，训练点 +${result.count * 5_000}`);
    this.game.notify(result.mentorId, 'important', `学员达成 ${result.count} 项里程碑，奖励已到账`);
  }
}
