import { ROOKIE_ROUTES, type RookieActivity, type RookieProgress, type RookieRoute } from '@xj/shared/missions/learning';
import { whereIs } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { loyaltyRow } from '../faction/factionRepo';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { periodic } from './repo';

const entries = Object.entries(ROOKIE_ROUTES) as [RookieRoute, typeof ROOKIE_ROUTES[RookieRoute]][];
const progress = new Map<RookieActivity, { route: RookieRoute; index: number; goal: number }>();
for (const [route, definition] of entries) {
  definition.steps.forEach(([activity, , goal = 1], index) => progress.set(activity, { route, index, goal }));
}

export async function routesOf(q: Queryable, charId: number): Promise<RookieProgress[]> {
  const rows = await q.query<{ route_key: RookieRoute; step: number; step_count: number; completed_at: number | null }>(
    `select route_key,step,step_count,completed_at from rookie_route where character_id=$1`, [charId],
  );
  return rows.map(({ route_key, step, step_count, completed_at }) => ({ route: route_key, step, stepCount: step_count, completed: completed_at != null }));
}

export async function rookieEligible(game: GameServer, q: Queryable, charId: number, rank: number): Promise<boolean> {
  return (await factionOf(game).rankOf(charId, q)) >= rank && (await periodic(q, charId, 'tutorial'))?.data.done === true;
}

export async function atRookieStep(game: GameServer, q: Queryable, charId: number, activity: RookieActivity): Promise<boolean> {
  const record = progress.get(activity);
  if (!record || !await rookieEligible(game, q, charId, ROOKIE_ROUTES[record.route].minRank)) return false;
  const [row] = await q.query<{ step: number; completed_at: number | null }>(
    `select step, completed_at from rookie_route where character_id=$1 and route_key=$2 for update`,
    [charId, record.route],
  );
  return (row?.step ?? 0) === record.index && row?.completed_at == null;
}

/** 根据已确认的业务结果推进路线，结业物品与路线进度共同提交。 */
export async function recordRookieActivity(game: GameServer, q: Queryable, charId: number, activity: RookieActivity, eventKey: number | string): Promise<boolean> {
  const record = progress.get(activity);
  if (!record) return false;
  const { route, index, goal } = record;
  const definition = ROOKIE_ROUTES[route];
  if (!await rookieEligible(game, q, charId, definition.minRank)) return false;
  if (index === 0) await q.query(`insert into rookie_route(character_id,route_key) values($1,$2) on conflict do nothing`, [charId, route]);
  const [row] = await q.query<{ step: number; step_count: number; completed_at: number | null }>(
    `select step,step_count,completed_at from rookie_route where character_id=$1 and route_key=$2 for update`, [charId, route],
  );
  if (row?.step !== index || row.completed_at != null) return false;
  const [credit] = await q.query(`insert into rookie_activity (character_id,activity,event_key) values($1,$2,$3) on conflict do nothing returning character_id`,
    [charId, activity, String(eventKey)]);
  if (!credit) return false;
  const stepComplete = row.step_count + 1 >= goal;
  const finished = stepComplete && index + 1 === definition.steps.length;
  const at = game.now();
  await q.query(`update rookie_route set step=$3,step_count=$4,completed_at=$5 where character_id=$1 and route_key=$2`,
    [charId, route, stepComplete ? index + 1 : index, stepComplete ? 0 : row.step_count + 1, finished ? at : null]);
  if (finished) {
    const row = await loyaltyRow(q, charId);
    if (!row) throw new Error(`结业角色 ${charId} 不存在`);
    const stationId = (await whereIs(q, charId)).docked ?? row.clone_base_station_id;
    for (const [key, quantity] of Object.entries(definition.rewards)) {
      const type = game.pack.items[key];
      if (!type) throw new Error(`缺少入门奖励物品 ${key}`);
      await game.assets.putInto(q, charId, { type_key: key, packaged: type.category === 'ship', bound: key === 'rookie_hire_week' },
        quantity, { kind: 'hangar', stationId }, 'MISSION', `rookie:${route}`);
    }
  }
  return true;
}
