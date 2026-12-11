import { afterEach, describe, expect, it } from 'vitest';
import type { InventoryView } from '@xj/shared/asset/types';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import type { Db } from '../src/db/db';
import { pilotedShip } from '../src/db/repos/shipRepo';
import type { GameServer } from '../src/game';
import { STEP_BUDGET_MS } from '../src/universe/universe';
import { makePlayer, map, startGame, stopGame, TestClient, tickUntil } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { Universe } from '../src/universe/universe';

let g: { game: GameServer; port: number; db: Db } | null = null;
afterEach(async () => {
  if (g) await stopGame(g);
  g = null;
});

const sysByName = (n: string) => Object.values(map.systems).find((s) => s.name === n)!;
const lifeng = sysByName('砺锋');
const hub = sysByName('万象港');
const isSpaceEnter = (f: { type: MsgType; payload: unknown }) => f.type === MsgType.SystemEnter && (f.payload as SystemEnterPayload).dockedStationId == null;

describe('M1 验收', () => {
  it('m1 acceptance: new pilot autopilots from newbie system to wanxiang hub and docks', async () => {
    g = await startGame({ tickMs: 0 });
    const p = await makePlayer(g.game, '验收甲');
    const c = await TestClient.connect(g.port, p.username, p.password);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    await c.request(MsgType.Undock);
    await c.waitFor(isSpaceEnter);
    const target = hub.stationIds[0];
    expect((await c.request(MsgType.SetDestination, { destination: target })).type).toBe(MsgType.Ok);
    expect((await c.request(MsgType.AutopilotToggle, { on: true })).type).toBe(MsgType.Ok);
    await tickUntil(g.game, () => g!.game.sessions.get(p.characterId)?.dockedStationId === target, 1200);
    expect((await pilotedShip(g.db, p.characterId))?.station_id).toBe(target);
    c.close();
  });

  it('m1 acceptance: asset round trip', async () => {
    g = await startGame({ tickMs: 0 });
    const p = await makePlayer(g.game, '验收乙');
    const st = lifeng.stationIds[0];
    const c = await TestClient.connect(g.port, p.username, p.password);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    const gun = await g.game.assets.grant(p.characterId, 'rapid_gun_s', 10, st, 'GM');
    const pk = await g.game.assets.grant(p.characterId, 'shuttle_spear', 1, st, 'GM');
    const inv = async (loc: object) => (await c.request(MsgType.InventoryQuery, { location: loc })).payload as InventoryView;
    const hangar = { kind: 'hangar', stationId: st };
    const myShip = (await inv(hangar)).ships.find((s) => s.active)!.id;
    expect((await c.request(MsgType.ItemMove, { itemId: gun, quantity: 3, to: { kind: 'cargo', shipId: myShip } })).type).toBe(MsgType.Ok);
    const split = await c.request(MsgType.ItemSplit, { itemId: gun, quantity: 2 });
    expect(split.type).toBe(MsgType.Ok);
    expect((await c.request(MsgType.ItemStack, { targetId: gun, sourceIds: [(split.payload as { itemId: number }).itemId] })).type).toBe(MsgType.Ok);
    const asm = await c.request(MsgType.ShipAssemble, { itemId: pk });
    const spear = (asm.payload as { shipId: number }).shipId;
    expect((await c.request(MsgType.ItemRepackage, { shipId: spear })).type).toBe(MsgType.Ok);
    const h = await inv(hangar);
    expect(h.items.find((i) => i.typeKey === 'rapid_gun_s')?.quantity).toBe(7);
    expect(h.items.find((i) => i.typeKey === 'shuttle_spear')).toMatchObject({ packaged: true, quantity: 1 });
    expect((await inv({ kind: 'cargo', shipId: myShip })).items.find((i) => i.typeKey === 'rapid_gun_s')?.quantity).toBe(3);
    // 流水与库存一致：每个物品编号的流水之和 = 当前数量
    const led = await g.db.query<{ item_id: number; s: number }>(`select item_id, sum(delta)::int as s from item_ledger group by item_id`);
    const live = new Map((await g.db.query<{ id: number; quantity: number }>(`select id, quantity from item`)).map((r) => [r.id, r.quantity]));
    for (const r of led) expect(r.s).toBe(live.get(r.item_id) ?? 0);
    c.close();
  });

  it('five active systems step under budget', () => {
    const u = new Universe(map, pack, seededRng(9));
    const ids = Object.values(map.systems).slice(0, 5).map((s) => s.id);
    for (const id of ids) {
      const sys = u.activate(id);
      const at = sys.layout.spawn;
      const fits = ['fit_spear_std', 'fit_axe_std', 'fit_longji_std'];
      const npcs = ['npc_raider', 'npc_waylayer', 'npc_blade_tooth'];
      for (let i = 0; i < 6; i++) {
        sys.ai.createSquadron(sys, { name: `友${i}`, owner: null, side: 'player', fitting: fits[i % 3], count: 5, pos: { x: at.x - 5_000, y: at.y, z: at.z + i * 1_500 } });
        const n = pack.npcs[npcs[i % 3]];
        sys.ai.createSquadron(sys, { name: `敌${i}`, owner: null, side: 'unflagged', fitting: n.fitting, count: 5, pos: { x: at.x + 5_000, y: at.y, z: at.z + i * 1_500 }, npcKey: n.key, bounty: n.bounty, skillLevel: 2 });
      }
    }
    const total = [...u.systems.values()].reduce((n, s) => n + s.ships().length, 0);
    expect(total).toBe(5 * 60);
    let max = 0;
    for (let i = 0; i < 60; i++) max = Math.max(max, u.tick().durationMs);
    expect(max).toBeLessThan(STEP_BUDGET_MS);
  });
});
