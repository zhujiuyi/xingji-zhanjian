import { FACTIONS, type ConfigPack, type FactionKey } from '@xj/shared/config/types';
import { encodeFleetOwner } from '@xj/shared/military/types';
import type { StarMap } from '@xj/shared/world/starMap';
import type { Db } from '../db/db';
import { tradeHubs } from '../market/regions';
import { OPENED_AT_KEY } from '../skills/skillService';

const VERIFIED_AT_KEY = 'world_seed_verified_at';
const MAP_VERSION_KEY = 'world_map_version';

/** 星图版本是十六进制哈希，按整数存入 server_state（bigint）。 */
function mapVersionCode(map: StarMap): number | null {
  return /^[0-9a-f]{1,12}$/i.test(map.version) ? Number.parseInt(map.version, 16) : null;
}

/** 核对持久化的星图与开服时钟，首次再核对会随游玩变化的初始数据。 */
export function verifyWorldSeed(db: Db, map: StarMap, pack: ConfigPack, now: number) {
  return db.tx(async (q) => {
    const clock = await q.query<{ key: string; value: number }>(
      'select key, value from server_state where key = any($1::text[])', [[OPENED_AT_KEY, VERIFIED_AT_KEY, MAP_VERSION_KEY]],
    );
    const openedAt = clock.find((row) => row.key === OPENED_AT_KEY)?.value;
    const verifiedAt = clock.find((row) => row.key === VERIFIED_AT_KEY)?.value;
    if (!openedAt || openedAt > now) throw new Error('开服数据不完整：开局时钟');
    const storedMap = clock.find((row) => row.key === MAP_VERSION_KEY)?.value;
    const mapCode = mapVersionCode(map);
    if (storedMap != null && mapCode != null && Number(storedMap) !== mapCode) {
      throw new Error(`星图版本与开服时不一致：数据库 ${Number(storedMap).toString(16)}，当前 ${map.version}`);
    }
    // 首次校验时记录；早于本项校验开服的世界在下次启动时补记
    if (storedMap == null && mapCode != null) {
      await q.query('insert into server_state (key, value) values ($1, $2) on conflict (key) do nothing', [MAP_VERSION_KEY, mapCode]);
    }
    const systemIds = Object.values(map.systems).map((system) => system.id);
    const regionIds = Object.values(map.regions).map((region) => region.id);
    const planetIds = Object.values(map.planets).map((planet) => planet.id);
    const [base] = await q.query<{ systems: number; regions: number; planets: number }>(
      `select (select count(*)::int from system_state where system_id = any($1::int[])) as systems,
              (select count(*)::int from region_state where region_id = any($2::int[])) as regions,
              (select count(*)::int from planet_state where planet_id = any($3::bigint[]) and controlled_at is not null) as planets`,
      [systemIds, regionIds, planetIds],
    );
    if (base.systems !== systemIds.length || base.regions !== regionIds.length || base.planets !== planetIds.length) {
      throw new Error(`开服数据不完整：星图 ${base.systems}/${systemIds.length} 星系、${base.regions}/${regionIds.length} 星域、${base.planets}/${planetIds.length} 星球`);
    }
    if (verifiedAt) return { ...base, openedAt, verifiedAt, mapVersion: map.version };

    const factions = await q.query<{
      faction_key: FactionKey;
      capital_system_id: number;
      territory: number;
      garrisons: number;
      depots: number;
      commanders: number;
      fleets: number;
    }>(
      `select state.faction_key, state.capital_system_id,
              (select count(*)::int from planet_state where controller_key = state.faction_key) as territory,
              (select count(*)::int from planet_garrison where faction_key = state.faction_key) as garrisons,
              (select count(*)::int from npc_depot where owner = state.faction_key and stock > 0) as depots,
              (select count(*)::int from npc_commander where owner_type = 'npcFaction' and owner_id = owners.owner_id) as commanders,
              (select count(*)::int from fleet where owner_type = 'npcFaction' and owner_id = owners.owner_id) as fleets
       from unnest($1::text[], $2::bigint[]) as owners(faction_key, owner_id)
       join npc_faction_state state using (faction_key)`,
      [FACTIONS, FACTIONS.map((faction) => encodeFleetOwner({ type: 'npcFaction', faction }).ownerId)],
    );
    const army = pack.npcArmy;
    for (const faction of FACTIONS) {
      const homeSystems = Object.values(map.systems).filter((system) => system.faction === faction);
      const territories = homeSystems.reduce((sum, system) => sum + system.planetIds.length, 0);
      const row = factions.find((state) => state.faction_key === faction);
      if (!row || row.capital_system_id !== homeSystems.find((system) => system.isCapital)?.id ||
          row.territory !== territories || row.garrisons !== territories || row.depots === 0 ||
          row.commanders !== army.commanders.perFaction || row.fleets < 1 + army.mobile.main + army.mobile.standard) {
        throw new Error(`开服数据不完整：势力 ${faction} ${JSON.stringify(row ?? {})}`);
      }
    }
    const hubs = tradeHubs(map, pack);
    const markets = await q.query<{ station_id: number; buys: number; sells: number }>(
      `select station_id, count(*) filter (where is_buy)::int as buys, count(*) filter (where not is_buy)::int as sells
       from market_order where npc_tier is not null and state = 'open' and qty_left > 0 group by station_id`,
    );
    for (const [, stationId] of hubs) {
      if (!markets.some((market) => market.station_id === stationId && market.buys > 0 && market.sells > 0)) {
        throw new Error(`开服数据不完整：NPC 商行站 ${stationId}`);
      }
    }
    const [merchant] = await q.query<{ depots: number }>(
      "select count(*)::int as depots from npc_depot where owner = 'wanxiang' and stock > 0",
    );
    if (!hubs.length || !merchant.depots) throw new Error('开服数据不完整：商行或万象物资库');
    await q.query('insert into server_state (key, value) values ($1, $2) on conflict (key) do nothing', [VERIFIED_AT_KEY, now]);
    return { ...base, openedAt, verifiedAt: now, mapVersion: map.version, factions, marketHubs: hubs.length, merchantDepots: merchant.depots };
  });
}
