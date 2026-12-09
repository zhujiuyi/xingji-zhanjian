import type { Db } from '../db/db';
import type { ShipRow } from '../db/rows';
import type { GameServer } from '../game';
import { worldEventOf } from '../worldEvent/index';

export interface RecoveryReport {
  lingering: number;
  docked: number;
  gone: number;
}

/**
 * 开服恢复（《系统流程补遗》1.3；M1 计划任务 11）。
 * 关键事件发生时已立即写库（跃迁中按落点、跳门按目标星门抵达点、停靠中按已停靠），运动状态最多丢 60 s。
 * 停机前 active / lingering 的舰船按掉线处理：放回模拟、从开服起重新计停留时间；gone 的不放回，等上线。
 */
export async function recoverOnBoot(db: Db, game: GameServer): Promise<RecoveryReport> {
  const rows = await db.query<ShipRow>(`select * from ship where station_id is null and space_state in ('active', 'lingering')`);
  for (const row of rows) {
    const rift = game.universe.riftLayouts.has(row.system_id);
    if (!rift && !game.universe.raidLayouts.has(row.system_id) && !game.map.systems[row.system_id]) continue;
    if (rift && row.pilot_character_id != null) await worldEventOf(game).rifts.loadPilotSkills(row.pilot_character_id);
    const modules = await game.loadModules(row.id);
    const ent = game.universe.placeShip(row, modules);
    const st = game.linger.start(ent.id, game.universe.time, false);
    await db.query(`update ship set space_state = 'lingering', linger_until = $2 where id = $1`, [row.id, Date.now() + (st.until - game.universe.time) * 1000]);
  }
  const [d] = await db.query<{ n: number }>(`select count(*)::int as n from ship where station_id is not null`);
  const [g] = await db.query<{ n: number }>(`select count(*)::int as n from ship where space_state = 'gone'`);
  return { lingering: rows.length, docked: d.n, gone: g.n };
}
