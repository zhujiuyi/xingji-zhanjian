import { playerFactionKey, type PolityKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { PlanetDef, StarMap } from '@xj/shared/world/starMap';
import { createItem } from '../src/db/repos/itemRepo';
import type { GameServer } from '../src/game';
import { nationOf } from '../src/nation/index';
import { structuresOf } from '../src/structure/index';
import { controlOf } from '../src/territory/index';
import { gmRankSet } from '../src/tools/gmTerritory';
import { baronCorp, type BaronCorp } from './territoryHelpers';

/**
 * M6 测试辅助（任务 6 起，任务 12 补全）：一键建玩家势力（男爵军团 + 无主星球已清守卫 + 势力核心部署完成）、附庸军团加入、给势力加星球。
 * 时钟由调用方控制：advance(ms) 推进测试时钟。
 */

const okOf = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string') throw new Error(JSON.stringify(r));
  return r as T;
};

/** 无主区、非高安、非新手、不在万象星域的星球（建国、加星球用） */
export function unownedPlanets(map: StarMap): PlanetDef[] {
  return Object.values(map.planets).filter((p) => {
    const s = map.systems[p.systemId];
    return s.faction == null && s.band !== 'high' && !s.isNewbie && map.regions[s.regionId].zone !== 'wanxiang';
  });
}

let pick = 0;
/** 每次取一颗还没用过、也不归任何势力控制的无主星球（隔几颗取，避免同一星系） */
export function nextUnownedPlanet(game: GameServer, filter?: (p: PlanetDef) => boolean): PlanetDef {
  const list = unownedPlanets(game.map);
  for (let guard = 0; guard < list.length * 8; guard++) {
    const p = list[(pick++ * 7) % list.length];
    if (controlOf(game).planetController(p.id) == null && (!filter || filter(p))) return p;
  }
  throw new Error('没有符合条件的无主星球');
}

/** 原住守卫已清除（7 天窗口内） */
export async function clearGuards(game: GameServer, planetId: number): Promise<void> {
  await game.db.query(
    `insert into planet_defense (planet_id, guards_cleared_at, updated_at) values ($1, $2, $2)
     on conflict (planet_id) do update set guards_cleared_at = excluded.guards_cleared_at, guards_respawn_at = null`,
    [planetId, game.now()],
  );
}

export interface NationFixture {
  id: number;
  key: `pf:${number}`;
  corp: BaronCorp;
  planet: PlanetDef;
  core: number;
}

/** 一键建国：男爵军团的座舰（运输舰）停到无主星球设施位旁，部署势力核心，推进到部署完成 */
export async function foundNation(game: GameServer, advance: (ms: number) => void, o: { name?: string; pool?: number } = {}): Promise<NationFixture> {
  const corp = await baronCorp(game, { rank: 3, pool: o.pool, name: o.name });
  const planet = nextUnownedPlanet(game);
  await clearGuards(game, planet.id);
  const S = structuresOf(game);
  const [ship] = await game.db.query<{ id: number }>(`select id from ship where pilot_character_id = $1`, [corp.leader]);
  const pos = S.slotPos(planet.id, null, 0);
  await game.db.query(`update ship set type_key = 'tieduo', station_id = null, system_id = $2, space_state = 'active', pos_x = $3, pos_y = $4, pos_z = $5 where id = $1`, [
    ship.id,
    planet.systemId,
    pos.x + 3_000,
    pos.y,
    pos.z,
  ]);
  const kit = await createItem(game.db, { typeKey: game.pack.structureTypes[game.pack.nation.coreStructureType].kitItem, quantity: 1, ownerId: corp.leader, locationType: 'cargo', locationId: Number(ship.id) }, 'GM');
  const r = okOf(await S.deploy(corp.leader, { itemId: Number(kit.id), planetId: planet.id, moonIndex: null, slot: 0 }));
  const core = r.structure!.id;
  advance(Math.max(0, (r.structure!.deployEndsAt ?? game.now()) - game.now()) + 1_000);
  await S.settleDue(game.now());
  const N = nationOf(game);
  await N.service.idle();
  const [pf] = await game.db.query<{ id: number }>(`select id from player_faction where main_corp_id = $1 and status = 'active'`, [corp.corpId]);
  if (!pf) throw new Error('建国没有完成');
  const id = Number(pf.id);
  return { id, key: playerFactionKey(id), corp, planet, core };
}

/** 附庸军团加入：新建一个男爵军团，申请加入、领袖批准，军团长爵位设为 rank（在玩家势力里） */
export async function joinVassal(game: GameServer, nation: NationFixture, o: { name?: string; rank?: number } = {}): Promise<BaronCorp> {
  const v = await baronCorp(game, { rank: 3, name: o.name });
  const N = nationOf(game);
  okOf(await N.org.membership(v.leader, { action: 'apply', factionId: nation.id }));
  okOf(await N.org.membership(nation.corp.leader, { action: 'approve', corpId: v.corpId }));
  await N.service.idle();
  if (o.rank != null) await gmRankSet(game, v.leader, o.rank);
  return v;
}

/** 让势力控制更多无主星球（GM 方式写控制层），返回这些星球 */
export async function addPlanets(game: GameServer, key: PolityKey, n: number, filter?: (p: PlanetDef) => boolean): Promise<PlanetDef[]> {
  const ps = Array.from({ length: n }, () => nextUnownedPlanet(game, filter));
  const ctl = controlOf(game);
  const ups = await game.db.tx((q) =>
    ctl.setPlanetsController(
      q,
      ps.map((p) => p.id),
      key,
      'gm',
    ),
  );
  ctl.publish(ups);
  return ps;
}
