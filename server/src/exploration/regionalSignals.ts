import type { ExplorationSiteTemplate, SignalConstants } from '@xj/shared/config/types';
import type { Vec3 } from '@xj/shared/math/vec3';
import type { SignalBand, SiteKind } from '@xj/shared/exploration/types';
import { resourceTemplateKind } from '@xj/shared/resource/templates';
import { mulberry32 } from '@xj/shared/world/systemLayout';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { pickExplorationSite } from './nativeThreats';
import { activeEvents } from '../npcEconomy/depotRepo';

const HOUR = 3600000;
const BAND: Partial<Record<SiteKind, SignalBand>> = { combat: 'red', resource: 'green', data: 'cyan', relic: 'gold' };
type Area = SignalConstants['perSystem'][keyof SignalConstants['perSystem']];
interface Existing { id: number; system_id: number; kind: SiteKind; site_key: string; expires_at: number; completed_at: number | null }
interface Vacancy { source_id: number; origin_system_id: number; kind: SiteKind; due_at: number }
interface NewSignal { system_id: number; code: string; kind: string; tier: number; band: string; hiddenness: number; pos_x: number; pos_y: number; pos_z: number; site_key: string; expires_at: number }

/** 星域共享一组自然信号名额。私人剧情信号与追踪线索独立于该配额。 */
export async function maintainSignalRegion(
  game: GameServer, q: Queryable, regionId: number, now: number,
  areaFor: (systemId: number) => Area, place: (systemId: number, rng: () => number) => Vec3,
): Promise<void> {
  const [known] = await q.query<{ next_due_at: number }>('select next_due_at from signal_region_pool where region_id=$1', [regionId]);
  if (known && known.next_due_at > now) return;
  await q.query('insert into signal_region_pool (region_id) values ($1) on conflict do nothing', [regionId]);
  const [locked] = await q.query<{ next_due_at: number }>('select next_due_at from signal_region_pool where region_id=$1 for update', [regionId]);
  if (locked.next_due_at > now) return;
  const ids = game.map.regions[regionId].systemIds;
  await q.query(`delete from signal where system_id=any($1::int[]) and expires_at <= $2 and code like 'ECO-%'`, [ids, now]);
  const cfg = game.pack.signals;
  const slots = ids.map((id) => ({ id, count: 0, area: areaFor(id) }));
  const byId = new Map(slots.map((s) => [s.id, s]));
  const target = Math.round(slots.reduce((n, s) => n + (s.area.min + s.area.max) / 2, 0));
  const existing = await q.query<Existing>(`select s.id,s.system_id,s.kind,s.site_key,s.expires_at,
      (select min(x.completed_at) from site_state x where x.signal_id=s.id) as completed_at
    from signal s where s.system_id=any($1::int[]) and s.owner_character_id is null and s.kind <> 'riftEntry'
      and s.code not like 'WVR-%' and s.code not like 'MTR-%' and s.code not like 'ECO-%' order by s.id`, [ids]);
  const expired: number[] = [];
  const gaps: Vacancy[] = [];
  let visible = 0;
  let nextCheck = Infinity;
  for (const s of existing) {
    const end = s.completed_at == null ? s.expires_at : Math.min(s.expires_at, s.completed_at + cfg.completedLingerS * 1000);
    if (end > now) {
      byId.get(s.system_id)!.count++;
      visible++;
      nextCheck = Math.min(nextCheck, end);
    } else {
      const fraction = mulberry32(s.id)();
      const delay = cfg.respawnDelayH.min + fraction * (cfg.respawnDelayH.max - cfg.respawnDelayH.min);
      expired.push(s.id);
      gaps.push({ source_id: s.id, origin_system_id: s.system_id, kind: s.kind, due_at: Math.round((s.completed_at ?? s.expires_at) + delay * HOUR) });
    }
  }
  if (expired.length) {
    await q.query(`insert into signal_refill (source_id,region_id,origin_system_id,kind,due_at)
      select x.source_id,$1,x.origin_system_id,x.kind,x.due_at from jsonb_to_recordset($2) as x(source_id bigint,origin_system_id int,kind text,due_at bigint)
      on conflict do nothing`, [regionId, JSON.stringify(gaps)]);
    await q.query('delete from signal where id=any($1::bigint[])', [expired]);
  }
  const vacancies = await q.query<Vacancy>('select * from signal_refill where region_id=$1 order by due_at,source_id', [regionId]);
  const rng = mulberry32(regionId + Math.floor(now / 1000));
  const additions: NewSignal[] = [];
  const fill = (gap?: Vacancy): boolean => {
    let candidates = slots.filter((s) => s.count < s.area.max);
    const under = candidates.filter((s) => s.count < s.area.min);
    if (under.length) candidates = under;
    const others = candidates.filter((s) => s.id !== gap?.origin_system_id);
    if (others.length) candidates = others;
    if (!candidates.length) return false;
    const selected = candidates[Math.floor(rng() * candidates.length)];
    const tier = selected.area.tiers[Math.floor(rng() * selected.area.tiers.length)];
    const tpl: ExplorationSiteTemplate | undefined = pickExplorationSite(game, selected.id, tier, rng, gap && BAND[gap.kind]);
    if (!tpl) return false;
    const pos = place(selected.id, rng);
    const code = Array.from({ length: 3 }, () => String.fromCharCode(65 + Math.floor(rng() * 26))).join('') + '-' + (100 + Math.floor(rng() * 900));
    const end = Math.round(now + (cfg.lifetimeH.min + rng() * (cfg.lifetimeH.max - cfg.lifetimeH.min)) * HOUR);
    additions.push({ system_id: selected.id, code, kind: tpl.kind, tier, band: tpl.band, hiddenness: cfg.hiddennessByTier[tier-1] ?? 5,
      pos_x: pos.x, pos_y: pos.y, pos_z: pos.z, site_key: tpl.key, expires_at: end });
    selected.count++;
    visible++;
    nextCheck = Math.min(nextCheck, end);
    return true;
  };
  const processed: number[] = [];
  for (const gap of vacancies) {
    if (gap.due_at > now) nextCheck = Math.min(nextCheck, gap.due_at);
    else if (visible >= target || fill(gap)) processed.push(gap.source_id);
  }
  // 首次初始化或旧数据库升级时，补齐尚未占用、也没有在等待补位的名额。
  while (visible + vacancies.length - processed.length < target && fill()) { /* fill 更新数量与坐标 */ }
  const economy = (await activeEvents(q, now)).filter((event) => event.region_id === regionId && (event.kind === 'oreBoom' || event.kind === 'relicSurge'));
  for (const event of economy) {
    const prefix = `ECO-${event.id}-`;
    const [initialized] = await q.query(`select id from signal where code like $1 limit 1`, [`${prefix}%`]);
    if (initialized) continue;
    const ore = event.kind === 'oreBoom';
    const template = game.pack.explorationSites[ore ? 'resource_t3' : 'relic_t4'];
    if (!template) continue;
    const oreSignal = (signal: Pick<NewSignal, 'kind' | 'site_key'>) => signal.kind === 'resource' && resourceTemplateKind(signal.site_key) === 'ore';
    const naturalOre = existing.filter((signal) => oreSignal(signal) && signal.expires_at > now).length + additions.filter(oreSignal).length;
    const count = ore ? 2 * Math.max(naturalOre, 1) : ids.length * 2;
    for (let index = 0; index < count; index++) {
      const systemId = ids[index % ids.length];
      const pos = place(systemId, rng);
      additions.push({ system_id: systemId, code: `${prefix}${index + 1}`, kind: template.kind, tier: template.tier, band: template.band,
        hiddenness: cfg.hiddennessByTier[template.tier - 1], pos_x: pos.x, pos_y: pos.y, pos_z: pos.z, site_key: template.key, expires_at: event.ends_at });
    }
  }
  if (additions.length) await q.query(`insert into signal (system_id,code,kind,tier,band,hiddenness,pos_x,pos_y,pos_z,site_key,expires_at,created_at)
    select x.*,$2 from jsonb_to_recordset($1) as x(system_id int,code text,kind text,tier int,band text,hiddenness int,pos_x float8,pos_y float8,pos_z float8,site_key text,expires_at bigint)`,
    [JSON.stringify(additions), now]);
  if (processed.length) await q.query('delete from signal_refill where source_id=any($1::bigint[])', [processed]);
  await q.query('update signal_region_pool set next_due_at=$2 where region_id=$1', [regionId, Number.isFinite(nextCheck) ? nextCheck : now + HOUR]);
}
