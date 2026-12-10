import { COLLECTION_VOUCHER, DEFAULT_PORTRAIT } from '@xj/shared/appearance/types';
import { FACTION_NAME } from '@xj/shared/config/types';
import { WEAVER_RECORD } from '@xj/shared/exploration/archive';
import {
  DEFAULT_PROFILE_PRIVACY, LEADERBOARD_METRICS, LEADERBOARD_PERIODS, METRIC_SECTION, PROFILE_ACCESS, PROFILE_SECTIONS,
  type LeaderboardEntry, type LeaderboardMetric, type LeaderboardPeriod, type ProfileEvent,
  type ProfileSection, type ProfileView,
} from '@xj/shared/profile/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { rankNameOf } from '@xj/shared/formulas/faction';
import { whereIs } from '../asset/assetService';
import { reportsFor } from '../battle/battleRepo';
import { BACKGROUND_NAME, validCharacterName, type BackgroundKey } from '../character/characterService';
import { contractsOf } from '../contract/index';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { governanceOf } from '../governance/index';
import { nationOf } from '../nation/index';
import { skillsOf } from '../skills/index';
import { ACHIEVEMENTS, achieved, achievementViews } from './achievements';
import * as repo from './repo';

type ValueRow = { character_id: number; value: number | string };
type HullValue = { character_id: number; type_key: string; units: number | string };
const notFound: Fail = { code: 'INVALID_INPUT', params: { reason: 'profileMissing' } };
const positiveId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function since(period: LeaderboardPeriod, now: number): number {
  if (period === 'all') return 0;
  const date = new Date(now);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(period === 'month' ? 1 : date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return +date;
}

async function count(q: Queryable, statement: string, id: number): Promise<number> {
  const [value] = await q.query<{ total: number | string }>(statement, [id]);
  return Number(value.total);
}

export class ProfileService {
  constructor(private readonly game: GameServer) {}

  record(id: number, kind: ProfileEvent, source: string, value = 0, details = {}): Promise<void> {
    return repo.recordActivity(this.game.db, id, kind, source, this.game.now(), value, details);
  }

  private async titles(q: Queryable, id: number, earned: ReadonlyMap<string, number>): Promise<string[]> {
    const titles = await q.query<{ title: string }>(`select earned_title as title from story_progress where character_id=$1 and earned_title is not null
      union select title from world_event_prize where character_id=$1 and title is not null`, [id]);
    const pages = await count(q, `select count(*) as total from archive_fragment where character_id=$1`, id);
    const unlocked = ACHIEVEMENTS.flatMap((def) => def.title && earned.has(def.key) ? [def.title] : []);
    if (pages >= WEAVER_RECORD.pages.length) unlocked.push(WEAVER_RECORD.title);
    const political = await governanceOf(this.game).titles(q, id);
    return [...new Set([...titles.map((row) => row.title), ...unlocked, ...political])];
  }

  private async unlock(row: repo.ProfileRow): Promise<Map<string, number>> {
    const q = this.game.db;
    const id = row.id;
    const [events, rank, battle, raids, discoveries, production, trade, battleships, deepRift, mentorMilestones] = await Promise.all([
      repo.eventsCount(q, id, ['signal', 'auction']),
      count(q, `select coalesce(max(rank),0) as total from rank_record where character_id=$1`, id),
      reportsFor(q, id),
      count(q, `select count(distinct template_key) as total from raid_instance where participants @> jsonb_build_array($1::bigint) and status='cleared'`, id),
      count(q, `select count(*) as total from archive_discovery where character_id=$1`, id),
      count(q, `select count(*) as total from item_ledger where owner_id=$1 and code='BUILD_OUT' and delta>0`, id),
      count(q, `select count(*) as total from item_ledger where owner_id=$1 and code='TRADE'`, id),
      count(q, `select count(*) as total from profile_activity where character_id=$1 and kind='kill' and details->>'class'='battleship'`, id),
      count(q, `select count(*) as total from profile_activity where character_id=$1 and kind='rift' and value>1`, id),
      count(q, `select count(*) as total from mentor_milestone where mentor_id=$1`, id),
    ]);
    const commanded = Math.max(0, ...battle.flatMap(({ payload }) => payload.sides.filter((side) => side.ownerIds.includes(id)).map((side) => side.startShips)));
    const earned = await repo.earnedAchievements(q, id);
    const due = achieved({ rank, battleships, commanded, raidTypes: raids, firstDiscoveries: discoveries, production, trade, deepRift, mentorMilestones,
      signals: events.signal ?? 0, auctions: events.auction ?? 0, corp: Number(row.corp_id != null) }).filter((def) => !earned.has(def.key));
    if (!due.length) return earned;
    const now = this.game.now();
    const applied = await this.game.assets.queue.run(id, () => this.game.db.tx(async (tx) => {
      const unlocked: string[] = [];
      for (const def of due) {
        const [inserted] = await tx.query(`insert into profile_achievement(character_id,key,earned_at) values ($1,$2,$3)
          on conflict do nothing returning key`, [id, def.key, now]);
        if (!inserted) continue;
        await skillsOf(this.game).grantPoints(tx, id, def.trainingPoints, 'achievement');
        if (def.cosmetic) {
          const { docked } = await whereIs(tx, id);
          const hangar = { kind: 'hangar' as const, stationId: docked ?? row.clone_base_station_id };
          await this.game.assets.putInto(tx, id, { type_key: COLLECTION_VOUCHER, bound: false, packaged: false }, 1, hangar, 'MISSION', null);
        }
        unlocked.push(def.key);
      }
      return unlocked;
    }));
    if (applied.length) this.game.push(id, ['skills', 'inventory']);
    return repo.earnedAchievements(q, id);
  }

  private hullValue(rows: HullValue[]): Map<number, number> {
    const result = new Map<number, number>();
    for (const row of rows) {
      const value = Number(row.units) * (this.game.pack.items[row.type_key]?.basePrice ?? 0);
      result.set(row.character_id, (result.get(row.character_id) ?? 0) + value);
    }
    return result;
  }

  private async combat(id: number): Promise<NonNullable<ProfileView['combat']>> {
    const q = this.game.db;
    const [killed, lost, reports] = await Promise.all([
      q.query<{ kills: number; value: number | null }>(`select count(*)::int as kills,sum(value)::bigint as value from profile_activity where character_id=$1 and kind='kill'`, [id]),
      q.query<HullValue>(`select owner_id as character_id,type_key,count(*) as units from player_ship_loss where owner_id=$1 group by owner_id,type_key`, [id]),
      reportsFor(q, id),
    ]);
    const battles = reports.map(({ payload }) => ({ ships: payload.sides.reduce((sum, side) => sum + side.startShips, 0), at: payload.endedAt }));
    battles.sort((a, b) => b.ships - a.ships || b.at - a.at);
    return { kills: killed[0].kills, losses: lost.reduce((sum, row) => sum + Number(row.units), 0),
      killValue: Number(killed[0].value ?? 0), lossValue: this.hullValue(lost).get(id) ?? 0, largestBattle: battles[0] ?? null };
  }

  private async exploration(id: number): Promise<NonNullable<ProfileView['exploration']>> {
    const q = this.game.db;
    const [live, firstDiscoveries, archivePages] = await Promise.all([
      repo.eventsCount(q, id, ['signal', 'rift']),
      count(q, `select count(*) as total from archive_discovery where character_id=$1`, id),
      count(q, `select count(*) as total from archive_fragment where character_id=$1`, id),
    ]);
    return { signals: live.signal ?? 0, rifts: live.rift ?? 0, firstDiscoveries, archivePages };
  }

  private async fiefs(row: repo.ProfileRow): Promise<NonNullable<ProfileView['fiefs']>> {
    const q = this.game.db;
    const held = await q.query<{ id: number; kind: string; target_id: number; acquired_at: number | null }>(
      `select id,kind,target_id,acquired_at from fief where holder_type='corp' and holder_id=$1 order by acquired_at desc`, [row.corp_id]);
    const lost = await repo.activityOf(q, row.id, ['fiefLoss']);
    const name = (kind: string, id: number) => {
      const { planets, systems, regions } = this.game.map;
      return (kind === 'planet' ? planets[id] : kind === 'system' ? systems[id] : regions[id])?.name ?? `领地 ${id}`;
    };
    return [
      ...held.map((fief) => ({ name: name(fief.kind, fief.target_id), heldSince: fief.acquired_at, lostAt: null })),
      ...lost.map((event) => ({ name: name(String(event.details.kind), Number(event.details.targetId)), heldSince: typeof event.details.heldSince === 'number' ? event.details.heldSince : null, lostAt: event.at })),
    ];
  }

  async query(viewer: number, requested: unknown): Promise<ProfileView | Fail> {
    const who = requested ?? viewer;
    if (!positiveId(who) && !validCharacterName(who)) return notFound;
    const q = this.game.db;
    const row = await repo.profileRow(q, who);
    if (!row) return notFound;
    const own = viewer === row.id;
    const privacy = repo.effectivePrivacy(row);
    let sameCorp = false;
    if (!own) {
      const [block] = await q.query(`select 1 from contact_block where (character_id=$1 and target_id=$2) or (character_id=$2 and target_id=$1) limit 1`, [viewer, row.id]);
      if (block) return notFound;
      const [corp] = await q.query(`select 1 from corp_member where character_id=$1 and corp_id=$2`, [viewer, row.corp_id]);
      sameCorp = corp != null;
    }
    const canView = (section: ProfileSection) => own || privacy[section] === 'public' || (privacy[section] === 'corp' && sameCorp);
    const earned = own ? await this.unlock(row) : canView('achievements') ? await repo.earnedAchievements(q, row.id) : new Map<string, number>();
    const items = achievementViews(earned, own);
    const history = canView('history') ? await repo.activityOf(q, row.id, ['rank', 'loyalty']) : undefined;
    const loyalty = row.loyalty ?? (row.loyalty_changed_at == null ? row.origin_faction : null);
    const bounty = await contractsOf(this.game).bounties.totalFor(q, row.id);
    return {
      id: row.id, name: row.name, faction: row.origin_faction, background: BACKGROUND_NAME[row.origin_faction]?.[row.background as BackgroundKey] ?? row.background,
      loyalty, loyaltyName: eventFactionName(loyalty, this.game), rankName: eventRankName(this.game, loyalty, row.rank), rank: row.rank, corp: row.corp, portrait: row.portrait ?? DEFAULT_PORTRAIT, title: row.title, own,
      privacy: own ? privacy : undefined, titles: own ? await this.titles(q, row.id, earned) : undefined,
      ...(bounty > 0 ? { bounty } : {}),
      achievements: canView('achievements') ? { items, points: items.filter((item) => item.earnedAt != null).reduce((sum, item) => sum + item.points, 0) } : undefined,
      combat: canView('combat') ? await this.combat(row.id) : undefined,
      exploration: canView('exploration') ? await this.exploration(row.id) : undefined,
      fiefs: canView('fiefs') ? await this.fiefs(row) : undefined,
      history: history?.map((event) => ({ event: event.kind === 'rank' ? 'rank' : 'loyalty', at: event.at, value: String(event.details.label ?? '') })),
    };
  }

  settings(id: number, raw: Record<string, unknown>): Promise<Fail | null> {
    return this.game.assets.queue.run(id, () => this.game.db.tx((q) => this.saveSettings(q, id, raw)));
  }

  private async saveSettings(q: Queryable, id: number, raw: Record<string, unknown>): Promise<Fail | null> {
    const row = await repo.profileRow(q, id);
    if (!row) return notFound;
    const privacy = repo.effectivePrivacy(row);
    if (raw.privacy != null) {
      if (typeof raw.privacy !== 'object' || Array.isArray(raw.privacy)) return { code: 'INVALID_INPUT', params: { field: 'privacy' } };
      for (const [key, value] of Object.entries(raw.privacy)) {
        const section = PROFILE_SECTIONS.find((item) => item === key);
        const access = PROFILE_ACCESS.find((item) => item === value);
        if (!section || !access) return { code: 'INVALID_INPUT', params: { field: 'privacy' } };
        privacy[section] = access;
      }
    }
    const title = raw.title === undefined ? row.title : raw.title;
    if (title !== null && (typeof title !== 'string' || !(await this.titles(q, id, await repo.earnedAchievements(q, id))).includes(title))) {
      return { code: 'INVALID_INPUT', params: { field: 'title' } };
    }
    await q.query(`insert into profile_preferences(character_id,privacy,title) values ($1,$2::jsonb,$3)
      on conflict(character_id) do update set privacy=excluded.privacy,title=excluded.title`, [id, JSON.stringify(privacy), title]);
    return null;
  }

  private async values(metric: LeaderboardMetric, period: LeaderboardPeriod): Promise<Map<number, number>> {
    const q = this.game.db;
    const from = since(period, this.game.now());
    if (metric === 'industry') {
      return this.hullValue(await q.query<HullValue>(`select owner_id as character_id,type_key,sum(delta) as units from item_ledger
        where at >= $1 and code='BUILD_OUT' and delta>0 group by owner_id,type_key`, [from]));
    }
    const sql = {
      killValue: `select character_id,sum(value) as value from profile_activity where kind='kill' and at >= $1 group by character_id`,
      killLossRatio: `select character_id,sum(value) as value from profile_activity where kind='kill' and at >= $1 group by character_id`,
      signals: `select character_id,count(*) as value from profile_activity where kind='signal' and at >= $1 group by character_id`,
      discoveries: `select character_id,count(*) as value from archive_discovery where discovered_at >= $1 group by character_id`,
      contribution: `select split_part(account_key,':',2)::bigint as character_id,sum(delta_cumulative) as value
        from contribution_ledger where starts_with(account_key,'character:') and at >= $1 group by 1`,
      wealth: period === 'all' ? `select owner_id as character_id,sum(balance) as value from wallet where owner_type='character' and $1::bigint=0 group by owner_id`
        : `select split_part(wallet_key,':',2)::bigint as character_id,sum(amount) as value
          from wallet_ledger where starts_with(wallet_key,'character:') and at >= $1 group by 1`,
    }[metric];
    const values = await q.query<ValueRow>(sql, [from]);
    const result = new Map(values.map((row) => [row.character_id, Number(row.value)]));
    if (metric !== 'killLossRatio') return result;
    const loss = this.hullValue(await q.query<HullValue>(`select owner_id as character_id,type_key,count(*) as units
      from player_ship_loss where destroyed_at >= $1 group by owner_id,type_key`, [from]));
    return new Map([...result].map(([id, kills]) => [id, loss.get(id) ? kills / loss.get(id)! : Infinity]));
  }

  async leaderboard(metric: unknown, period: unknown): Promise<LeaderboardEntry[] | Fail> {
    const key = LEADERBOARD_METRICS.find((item) => item === metric);
    const span = LEADERBOARD_PERIODS.find((item) => item === period);
    if (!key || !span) return { code: 'INVALID_INPUT', params: { field: 'leaderboard' } };
    const values = await this.values(key, span);
    const field = METRIC_SECTION[key];
    const publicPlayers = await this.game.db.query<{ id: number; name: string }>(`select c.id,c.name from character c
      left join profile_preferences p on p.character_id=c.id where coalesce(p.privacy->>$1,$2)='public'`, [field, DEFAULT_PROFILE_PRIVACY[field]]);
    const rated = publicPlayers.filter((row) => (values.get(row.id) ?? 0) > 0);
    rated.sort((a, b) => values.get(b.id)! - values.get(a.id)! || a.id - b.id);
    return rated.slice(0, key === 'wealth' ? 10 : 50).map((row) => {
      const value = values.get(row.id)!;
      return { ...row, value: Number.isFinite(value) ? value : null };
    });
  }
}

/** 效忠对象名：NPC 势力中文名；玩家势力（`pf:<编号>`）取势力名；没有效忠为“自由人”。 */
export function eventFactionName(value: string | null, game?: GameServer): string {
  if (value == null) return '自由人';
  if (value in FACTION_NAME) return FACTION_NAME[value as keyof typeof FACTION_NAME];
  return (game && nationOf(game).service.byKey(value)?.name) || value;
}

/** 爵位名：NPC 势力按配置叫法，玩家势力按建国时定的爵位名。 */
export function eventRankName(game: GameServer, faction: string | null, rank: number): string {
  if (faction != null && !(faction in FACTION_NAME)) {
    const names = nationOf(game).service.byKey(faction)?.rank_names;
    if (names?.[rank]) return names[rank];
  }
  return rankNameOf(game.pack.faction, faction, rank);
}
