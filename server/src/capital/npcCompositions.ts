import { capital } from '@xj/shared/capital/travel';
import { FACTION_NAME } from '@xj/shared/config/types';
import { decodeFleetOwner } from '@xj/shared/military/types';
import type { GameServer } from '../game';
import { deleteSquadron, fleetById, insertSquadron, squadronsOf, updateSquadron, type HpPool } from '../military/fleetRepo';

/** 更新旧存档里尚在母港的 M6 主力和近卫编制，保留现有舰队编号、指挥官和剩余舰船血量。 */
export async function restoreNpcCapitalCompositions(game: GameServer): Promise<void> {
  const candidates = await game.db.query<{ id: number }>(
    `select id from fleet where owner_type = 'npcFaction' and status = 'docked'
     and (name like '% 主力舰队' or name like '%近卫舰队') order by id`,
  );
  const now = game.now();
  for (const { id } of candidates) {
    await game.db.tx(async q => {
      const f = await fleetById(q, id, true);
      if (f?.status !== 'docked' || f.station_id == null) return;
      const owner = decodeFleetOwner(f.owner_type, f.owner_id);
      if (owner?.type !== 'npcFaction') return;
      const faction = owner.faction;
      const system = game.map.systems[f.system_id];
      if (!system || system.faction !== faction || game.map.regions[system.regionId].zone !== 'core') return;
      const label = f.name.slice(FACTION_NAME[faction].length);
      if (label !== '近卫舰队' && !/^第 [1-9]\d* 主力舰队$/.test(label)) return;
      const kind = label === '近卫舰队' ? 'guard' : 'main';
      const fleet = await squadronsOf(q, [id]);
      const target = game.pack.npcArmy.formations[faction][kind];
      const capitals = target.filter(s => capital(game.pack.ships[s.typeKey]));
      if (!capitals.length || fleet.some(s => capital(game.pack.ships[s.type_key]))) return;
      const battleships = fleet.filter(s => game.pack.ships[s.type_key]?.class === 'battleship');
      const configured = new Map(target.map(s => [s.typeKey, s.count]));
      const n = capitals.reduce((sum, s) => sum + s.count, 0);
      if (battleships.reduce((sum, s) => sum + s.count, 0) < 8 + n) return;
      const migrated = await q.query(
        'insert into npc_capital_composition (fleet_id) values ($1) on conflict do nothing returning fleet_id',
        [id],
      );
      if (!migrated.length) return;
      let remaining = n;
      for (const s of battleships) {
        const remove = Math.min(remaining, Math.max(0, s.count - (configured.get(s.type_key) ?? 0)));
        if (!remove) continue;
        const count = s.count - remove;
        if (!count) await deleteSquadron(q, s.id);
        else {
          const hpPool: HpPool = {};
          for (const layer of ['shield', 'armor', 'hull'] as const) {
            if (s.hp_pool[layer] != null) hpPool[layer] = s.hp_pool[layer] * count / s.count;
          }
          await updateSquadron(q, s.id, { count, hpPool }, now);
        }
        remaining -= remove;
      }
      for (const s of capitals) await insertSquadron(q, { fleetId: id, ...s, crewGrade: game.pack.npcArmy.crewGrade[kind], at: now });
    });
  }
}
