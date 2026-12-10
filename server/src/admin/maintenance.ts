import { MsgType } from '@xj/shared/protocol/messages';
import { registerBackups } from './backup';
import type { GameServer } from '../game';
import type { Queryable } from '../db/db';

const KEY = 'planned_maintenance_end';
const MINUTE = 60_000;
export const MAINTENANCE_MS = 10 * MINUTE;
export async function maintenanceEnd(q: Queryable): Promise<number> {
  const [r] = await q.query<{ value: number }>('select value from server_state where key=$1', [KEY]);
  return Number(r?.value ?? 0);
}
export async function saveMaintenance(q: Queryable, endAt: number) {
  await q.query('insert into server_state(key,value) values($1,$2) on conflict(key) do update set value=excluded.value', [KEY, endAt]);
}
export class Maintenance {
  private endAt = 0;
  private dispatched = false;
  onDue?: () => void;
  constructor(private game: GameServer) {
    registerBackups(game);
    game.scheduler.every('plannedMaintenance', 1000, async () => {
      const now = this.game.now();
      if (this.endAt <= now || now < this.endAt - MAINTENANCE_MS || this.dispatched || !this.onDue) return;
      this.dispatched = true;
      setTimeout(() => this.onDue?.(), 0);
    });
    game.events.on('characterOnline', ({ charId }) => {
      if (this.endAt > this.game.now()) game.sessions.get(charId)?.send(MsgType.ServerNotice, this.notice());
    });
  }
  private notice() {
    return { kind: 'maintenance', startAt: this.endAt ? this.endAt - MAINTENANCE_MS : 0, endAt: this.endAt };
  }
  update(endAt: number) {
    this.endAt = endAt;
    this.dispatched = false;
    for (const s of this.game.sessions.values()) s.send(MsgType.ServerNotice, this.notice());
  }
  async restore() {
    this.endAt = await maintenanceEnd(this.game.db);
    const now = this.game.now();
    if (this.onDue && this.endAt > now && now >= this.endAt - MAINTENANCE_MS) {
      this.game.log('计划维护中，恢复服务时间 ' + new Date(this.endAt).toISOString());
      await new Promise((resolve) => setTimeout(resolve, this.endAt - now));
    }
  }
}
