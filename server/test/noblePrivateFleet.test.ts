import { expect, it } from 'vitest';
import { buildSquad, ROUND_S } from '@xj/shared/formulas/battle';
import { systemGraph } from '@xj/shared/world/starMap';
import { battlesOf } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { fleetById, fleetsOf, squadronsOf, updateFleet, updateSquadron } from '../src/military/fleetRepo';
import { npcArmyOf } from '../src/npcArmy/index';
import { creditDepot, depotCell } from '../src/npcEconomy/depotRepo';
import { npcEconomyOf } from '../src/npcEconomy/index';
import { strategicOf } from '../src/strategic/index';
import { strategyAiOf } from '../src/strategyAi/index';
import { controlOf } from '../src/territory/control';
import { map, stopGame } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('musters a noble private fleet from existing forces and replaces its battle losses from the faction depot', async () => {
  let clock = Date.UTC(2026, 11, 25, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, now: () => clock, rng: seededRng(73), log: () => {} });
  try {
    await game.start();
    const faction = 'xuanqiong';
    const rival = 'yaoguang';
    const control = controlOf(game);
    const graph = systemGraph(map);
    const front = control.systemsOf(faction).filter((id) => graph.get(id)?.some((neighbor) => control.systemController(neighbor) === rival))
      .sort((a, b) => a - b)[0];
    const regionId = map.systems[front].regionId;
    const [noble] = await db.query<{ id: number }>(`select id from npc_noble where faction_key=$1 order by rank desc,id limit 1`, [faction]);
    await db.query(`update fief set holder_type='noble',holder_id=$2 where kind='region' and target_id=$1`, [regionId, noble.id]);
    const ai = strategyAiOf(game).service;
    const owner = ai.ownerIdOf(faction);
    const regular = await fleetsOf(db, owner);
    const regularShips = await squadronsOf(db, regular.map((fleet) => fleet.id));

    await ai.runCampaign(faction, rival);
    const assigned = await fleetsOf(db, owner);
    const [privateFleet] = assigned.filter((fleet) => fleet.noble_private_id === noble.id);
    expect(privateFleet).toMatchObject({ owner_id: owner, owner_type: 'npcFaction', noble_depot_region_id: regionId });
    expect(regular.some((fleet) => fleet.id === privateFleet.id)).toBe(true);
    expect(await squadronsOf(db, [privateFleet.id])).toEqual(regularShips.filter((squad) => squad.fleet_id === privateFleet.id));
    expect(privateFleet.orders[0]).toMatchObject({ kind: 'garrison', systemId: front });

    let arrived = privateFleet;
    for (let jump = 0; jump < 20 && arrived.status === 'marching'; jump++) {
      clock = arrived.next_arrive_at!;
      await strategicOf(game).advance();
      arrived = (await fleetById(db, privateFleet.id))!;
    }
    expect(arrived).toMatchObject({ system_id: front, status: 'garrison' });
    const defenders = await squadronsOf(db, [arrived.id]);
    const original = defenders.reduce((sum, squad) => sum + squad.count, 0);
    await updateFleet(db, arrived.id, { tactics: { ...arrived.tactics, retreatAt: 1 } }, clock);
    for (const squad of defenders) await updateSquadron(db, squad.id, { hpPool: { shield: 0, armor: 0, hull: 100 * squad.count } }, clock);
    const enemy = pack.npcArmy.formations[rival].main.map((unit, i) => buildSquad(pack, {
      id: -10_000 - i, fleetId: null, ownerId: null, typeKey: unit.typeKey, count: unit.count * 3,
    })!);
    const battles = battlesOf(game);
    const battleId = await battles.openBattle(front, [(await fleetById(db, arrived.id))!], [], { label: '边境敌舰', squads: enemy });
    expect(battleId).not.toBeNull();
    for (let round = 0; round < 30 && battles.battleIn(front); round++) {
      clock += ROUND_S * 1000;
      await battles.tick();
    }
    expect(battles.battleIn(front)).toBeUndefined();

    const losses = await db.query<{ type_key: string; count: number; region_id: number }>(`select type_key,count,region_id from npc_replenish where target=$1`, [`fleet:${arrived.id}`]);
    const missing = losses.reduce((sum, row) => sum + row.count, 0);
    const [report] = await db.query<{ payload: { sides: Array<{ endShips: number; losses: unknown }> } }>(`select payload from battle_report where battle_id=$1`, [battleId]);
    expect(report.payload.sides[0].endShips).toBe(0);
    expect(missing).toBe(original);
    expect(await squadronsOf(db, [arrived.id])).toHaveLength(0);
    expect((await fleetById(db, arrived.id))?.noble_private_id).toBe(noble.id);

    const inventory = new Map<string, number>();
    for (const loss of losses) {
      expect(loss.region_id).toBe(regionId);
      const { category, factor } = pack.npcEconomy.items[loss.type_key];
      inventory.set(category, (inventory.get(category) ?? 0) + loss.count * factor);
    }
    await npcEconomyOf(game).settleHour(clock);
    const produced = new Map<string, number>();
    for (const [category, quantity] of inventory) {
      const cell = await depotCell(db, faction, regionId, category);
      expect(cell?.target).toBeGreaterThanOrEqual(quantity - 1e-6);
      expect(cell?.stock).toBeGreaterThan(0);
      produced.set(category, cell!.stock);
      await creditDepot(db, faction, regionId, category, quantity, clock);
    }
    expect(await npcArmyOf(game).replenish(faction)).toBe(missing);
    for (const [category, stock] of produced) expect((await depotCell(db, faction, regionId, category))?.stock).toBeCloseTo(stock);
    expect((await squadronsOf(db, [arrived.id])).reduce((sum, squad) => sum + squad.count, 0)).toBe(original);
  } finally {
    await stopGame({ game, db });
  }
});
