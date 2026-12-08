import { afterEach, describe, expect, it } from 'vitest';
import { MsgType } from '@xj/shared/protocol/messages';
import { DEFAULT_TACTICS, TACTIC_SKILL_ORDER } from '@xj/shared/military/types';
import type { Db } from '../src/db/db';
import type { GameServer } from '../src/game';
import { startGame, stopGame } from './gameHelpers';

let g: { game: GameServer; port: number; db: Db } | null = null;
afterEach(async () => {
  if (g) await stopGame(g);
  g = null;
});

describe('M3 骨架', () => {
  it('m3 message numbers stay in their ranges and are unique', () => {
    const vals = Object.values(MsgType).filter((v): v is number => typeof v === 'number');
    expect(new Set(vals).size).toBe(vals.length);
    const inRange = (lo: number, hi: number, keys: (keyof typeof MsgType)[]) =>
      keys.every((k) => (MsgType[k] as number) >= lo && (MsgType[k] as number) <= hi);
    expect(inRange(360, 369, ['MilitaryQuery', 'FleetRecruit', 'FleetDismiss', 'FleetOrganize', 'FleetTemplateSave', 'FleetTemplateApply', 'CommanderHire', 'CommanderAssign', 'FleetTactics', 'HireOffersQuery'])).toBe(true);
    expect(inRange(370, 379, ['StrategicOrderSet', 'StrategicOrderCancel', 'StrategicQuery', 'RoutePreview'])).toBe(true);
    expect(inRange(380, 389, ['BattleReportList', 'BattleReportGet'])).toBe(true);
    expect(inRange(390, 399, ['DefensePlanSave', 'DefensePlanDelete', 'DefensePlanQuery', 'DelegationGrant', 'DelegationRevoke', 'DelegationQuery'])).toBe(true);
    expect([MsgType.StrategicUpdate, MsgType.BattleUpdate]).toEqual([220, 221]);
    expect(TACTIC_SKILL_ORDER).toEqual(['volley', 'shieldPool', 'ewSuppress', 'emergencyWarp']);
    expect(DEFAULT_TACTICS.retreatAt).toBe(0.4);
  });

  it('m3 tables exist after migrations and modules register', async () => {
    g = await startGame();
    const rows = await g.db.query<{ table_name: string }>(
      `select table_name from information_schema.tables where table_schema = 'public'
         and table_name in ('npc_commander','fleet','squadron','fleet_template','defense_plan','delegation','battle','battle_report')`,
    );
    expect(rows.map((r) => r.table_name).sort()).toEqual(['battle', 'battle_report', 'defense_plan', 'delegation', 'fleet', 'fleet_template', 'npc_commander', 'squadron']);
    // M3 事件可以收发（模块之间只走事件总线）
    const got: number[] = [];
    g.game.events.on('fleetChanged', (e) => {
      got.push(e.fleetId);
    });
    g.game.events.emit('fleetChanged', { ownerId: 1, fleetId: 7 });
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toEqual([7]);
  });
});
