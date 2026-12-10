import type { WorldEventQueryResult } from '@xj/shared/pve/types';
import type { OpportunityKind } from '@xj/shared/pve/worldEventConfig';
import type { EconomyEventKind } from '@xj/shared/npcEconomy/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { AU } from '@xj/shared/formulas/motion';
import { mulberry32 } from '@xj/shared/world/systemLayout';
import type { Queryable } from '../db/db';
import { addBalance } from '../db/repos/walletRepo';
import { whereIs } from '../asset/assetService';
import type { GameServer } from '../game';
import { activeEvents, insertEvent } from '../npcEconomy/depotRepo';
import { skillsOf } from '../skills/index';
import { stateOf } from './repo';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const KINDS = ['weaverEcho', 'meteorShower'] as const;
const INFO: Record<OpportunityKind, { name: string; prefix: string }> = {
  weaverEcho: { name: '织网回响', prefix: 'WVR' }, meteorShower: { name: '富矿流星群', prefix: 'MTR' },
};
interface EventRow { id: number; kind: OpportunityKind; system_id: number; starts_at: number; ends_at: number; signal_id: number | null }

export async function creditOpportunity(q: Queryable, signalId: number, charId: number, score: number, now: number): Promise<void> {
  if (!(score > 0)) return;
  await q.query(`insert into world_opportunity_score (event_id,character_id,score)
    select id,$2,$3 from world_opportunity where signal_id=$1 and finished_at is null and starts_at <= $4 and ends_at > $4
    on conflict (event_id,character_id) do update set score=world_opportunity_score.score+excluded.score`, [signalId, charId, score, now]);
}

export class OpportunityEvents {
  constructor(private readonly game: GameServer) {}

  async query(now: number, charId: number): Promise<WorldEventQueryResult> {
    const events = await this.game.db.query<EventRow>(`select * from world_opportunity where finished_at is null order by starts_at,id`);
    const economy = await activeEvents(this.game.db, now);
    const progress = await this.game.db.query<{ event_id: number; kind: OpportunityKind; score: number; reward_rank: number | null }>(
      `select p.event_id, e.kind, p.score, p.reward_rank from world_opportunity_score p join world_opportunity e on p.event_id=e.id
       where p.character_id=$1 order by e.starts_at desc limit 100`, [charId]);
    const scores = new Map(progress.map((record) => [record.event_id, record.score]));
    return { events: [...events.map((event) => ({ id: -Number(event.id), kind: event.kind, stage: event.starts_at > now ? 'omen' : 'outbreak',
      startsAt: event.starts_at, systemIds: [Number(event.system_id)], stageEndsAt: Number(event.starts_at > now ? event.starts_at : event.ends_at), score: scores.get(event.id) ?? 0 })),
      ...economy.flatMap((event) => event.region_id == null ? [] : [{ id: -1_000_000_000 - event.id, kind: event.kind, stage: 'outbreak',
        systemIds: this.game.map.regions[event.region_id]?.systemIds ?? [], startsAt: event.starts_at, stageEndsAt: event.ends_at }])],
      prizes: progress.flatMap((record) => record.reward_rank == null ? [] : [{ eventId: -record.event_id, kind: record.kind,
        rank: record.reward_rank, title: record.reward_rank === 3 ? `${INFO[record.kind].name}首功` : null }]) };
  }

  async tick(now: number): Promise<void> {
    const changed = await this.game.db.tx(async (q) => {
      const opened = (await stateOf(q, 'server_opened_at')) ?? now;
      const announcements: { name: string; systemId: number; start: boolean }[] = [];
      const rewards = new Set<number>();
      let eventFinished = false;
      for (const kind of KINDS) {
        let [entry] = await q.query<EventRow & { finished_at: number | null }>(`select * from world_opportunity where kind=$1 order by starts_at desc,id desc limit 1 for update`, [kind]);
        const rule = this.game.pack.worldEvent.opportunities[kind];
        if (entry && entry.ends_at <= now && entry.finished_at == null) {
          eventFinished = true;
          const awarded = await this.finish(q, entry, now);
          for (const char of awarded) rewards.add(char);
        }
        const seed = Math.imul(Math.floor((entry?.starts_at ?? Number(opened)) / HOUR_MS), 1009) + KINDS.indexOf(kind);
        const rng = mulberry32(seed);
        const interval = rule.intervalH.min + rng() * (rule.intervalH.max - rule.intervalH.min);
        const startsAt = (entry?.starts_at ?? Number(opened)) + Math.round(interval * HOUR_MS);
        const omen = this.game.pack.worldEvent.omenS;
        const noticeAt = startsAt - (omen.min + Math.floor(rng() * (omen.max - omen.min))) * 1000;
        if ((!entry || entry.ends_at <= now) && now >= noticeAt) {
          const candidates = Object.values(this.game.map.systems).filter((system) => !system.isNewbie && (kind === 'weaverEcho'
            ? this.game.map.regions[system.regionId].zone === 'deepWild' : system.beltIds.length > 0));
          if (candidates.length) {
            const system = candidates[Math.floor(rng() * candidates.length)];
            const start = Math.max(startsAt, now + omen.min * 1000);
            [entry] = await q.query<EventRow & { finished_at: number | null }>(`insert into world_opportunity(kind,system_id,starts_at,ends_at) values ($1,$2,$3,$4) returning *`,
              [kind, system.id, start, start + rule.durationH * HOUR_MS]);
            announcements.push({ name: INFO[kind].name, systemId: system.id, start: false });
          }
        }
        if (!entry || entry.starts_at > now || entry.ends_at <= now || entry.signal_id != null) continue;
        const tpl = this.game.pack.explorationSites[rule.site];
        if (!tpl) throw new Error(`世界事件 ${kind} 找不到探索模板 ${rule.site}`);
        const pos = this.game.map.planets[this.game.map.systems[entry.system_id].planetIds[0]]?.pos;
        const [signal] = await q.query<{ id: number }>(`insert into signal
          (system_id,code,kind,tier,band,hiddenness,pos_x,pos_y,pos_z,site_key,expires_at,created_at)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id`,
        [entry.system_id, `${INFO[kind].prefix}-${entry.id}`, tpl.kind, tpl.tier, tpl.band,
          this.game.pack.signals.hiddennessByTier[tpl.tier - 1], (pos?.x ?? 0) + AU, (pos?.y ?? 0) + 0.3 * AU, pos?.z ?? 0,
          tpl.key, entry.ends_at, now]);
        await q.query(`update world_opportunity set signal_id=$2 where id=$1`, [entry.id, signal.id]);
        announcements.push({ name: INFO[kind].name, systemId: entry.system_id, start: true });
      }
      const economyChanged = now - Number(opened) >= DAY_MS && await this.scheduleEconomy(q, now);
      return { announcements, rewards, eventFinished, economyChanged };
    });

    if (changed.announcements.length || changed.eventFinished || changed.economyChanged) {
      for (const s of this.game.sessions.values()) {
        s.send(MsgType.WorldEventUpdate, {});
        for (const e of changed.announcements) this.game.notify(s.characterId, 'important',
          `${this.game.map.systems[e.systemId].name} ${e.start ? '出现' : '预计出现'}${e.name}，打开世界事件窗口查看。`);
      }
    }
    for (const charId of changed.rewards) this.game.push(charId, ['skills', 'wallet', 'inventory', 'pve']);
  }

  private async scheduleEconomy(q: Queryable, now: number): Promise<boolean> {
    const key = 'npc_economy_event_day';
    const day = Math.floor(now / DAY_MS);
    const [scan] = await q.query(`insert into server_state(key,value) values ($1,$2)
      on conflict (key) do update set value=excluded.value where server_state.value < excluded.value returning value`, [key, day]);
    if (!scan) return false;
    const cfg = this.game.pack.strategyAi.economyEvents;
    const active = await activeEvents(q, now);
    if (active.length >= cfg.maxConcurrent) return false;
    const options = Object.entries(cfg.kinds) as [EconomyEventKind, { weight: number; days: number }][];
    const random = mulberry32(day * 1999);
    let roll = random() * options.reduce((sum, [, info]) => sum + info.weight, 0);
    const chosen = options.find(([, info]) => (roll -= info.weight) < 0);
    if (!chosen) return false;
    const [kind, info] = chosen;
    const candidates = Object.values(this.game.map.regions).filter((region) => !active.some((event) => event.region_id === region.id) &&
      (kind === 'relicSurge' ? region.zone === 'nearWild' || region.zone === 'deepWild' : kind === 'oreBoom' ? region.zone !== 'wanxiang' : region.zone === 'fief'));
    if (!candidates.length) return false;
    const region = candidates[Math.floor(random() * candidates.length)];
    await insertEvent(q, { kind, regionId: region.id, startsAt: now, endsAt: now + info.days * DAY_MS });
    if (kind === 'oreBoom' || kind === 'relicSurge') {
      await q.query(`update signal_region_pool set next_due_at=least(next_due_at,$2) where region_id=$1`, [region.id, now]);
    }
    return true;
  }

  private async finish(q: Queryable, event: EventRow, now: number): Promise<number[]> {
    const [closed] = await q.query(`update world_opportunity set finished_at=$2 where id=$1 and finished_at is null returning id`, [event.id, now]);
    if (!closed) return [];
    if (event.signal_id != null) await q.query('delete from signal where id=$1', [event.signal_id]);
    const players = await q.query<{ character_id: number; score: number }>(`select character_id,score from world_opportunity_score
      where event_id=$1 order by score desc,character_id`, [event.id]);
    const total = players.reduce((sum, player) => sum + player.score, 0);
    const cfg = this.game.pack.worldEvent;
    const points = this.game.pack.training.sources.worldEvent.perTier ?? [2000, 5000, 8000];
    const winners = players.flatMap(({ character_id, score }, index) => {
      const share = score / total;
      const rank = index === 0 ? 3 : share >= cfg.scoring.mainShare ? 2 : share >= cfg.scoring.participationShare ? 1 : 0;
      return rank ? [{ charId: character_id, rank }] : [];
    }).sort((a, b) => a.charId - b.charId);
    const ref = { type: 'worldOpportunity', id: event.id };
    for (const { charId, rank } of winners) {
      const [base] = await q.query<{ clone_base_station_id: number }>(`select clone_base_station_id from character where id=$1`, [charId]);
      if (!base) continue;
      const stationId = (await whereIs(q, charId)).docked ?? base.clone_base_station_id;
      const prize = cfg.prizes[rank - 1];
      await addBalance(q, 'character', charId, prize.coins, 'F02', ref, now);
      await this.game.assets.putInto(q, charId, { type_key: prize.item, packaged: false, bound: false }, 1, { kind: 'hangar', stationId }, 'MISSION', `worldOpportunity:${event.id}`);
      await skillsOf(this.game).grantPoints(q, charId, points[rank - 1], 'worldEvent', ref);
      await q.query(`update world_opportunity_score set reward_rank=$3 where event_id=$1 and character_id=$2`, [event.id, charId, rank]);
    }
    return winners.map(({ charId }) => charId);
  }
}
