import { expect, it } from 'vitest';
import { FACTION_NAME } from '@xj/shared/config/types';
import { encodeFleetOwner } from '@xj/shared/military/types';
import { isNpcFactionKey } from '@xj/shared/nation/types';
import { openDb } from '../src/db/db';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { fleetById, squadronsOf } from '../src/military/fleetRepo';
import { outpostById, outposts } from '../src/npcArmy/armyRepo';
import { borderOutpostsOf } from '../src/npcArmy/index';
import { dealDamage } from '../src/space/combat';
import { isStructure, type StructureEntity } from '../src/space/entity';
import type { StarSystem } from '../src/space/starSystem';
import { strategyAiOf } from '../src/strategyAi/index';
import { warOf } from '../src/war/index';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

const blow = { kin: 1e8, therm: 0, exp: 0, cor: 0 };

function structure(sys: StarSystem, id: number): StructureEntity | undefined {
  return [...sys.entities.values()].find((entity): entity is StructureEntity => isStructure(entity) && entity.typeKey === 'npc_border_outpost' && entity.structureId === -id);
}

it('materializes all border outposts and persists guard losses, repairs and capture across restart', async () => {
  let now = Date.UTC(2026, 11, 10, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const makeGame = () => new GameServer({ port: 0, tickMs: 0, db, map, pack, rng: seededRng(91), now: () => now, log: () => {} });
  let game = makeGame();
  const service = () => borderOutpostsOf(game);
  try {
    await game.start();
    const rows = await outposts(db);
    expect(rows).toHaveLength(8);
    for (const row of rows) {
      if (!isNpcFactionKey(row.faction_key)) throw new Error('据点缺少所属势力');
      const sys = game.universe.activate(row.system_id);
      expect(structure(sys, row.id)).toMatchObject({ visual: `边境据点_${FACTION_NAME[row.faction_key]}`, hp: pack.npcArmy.outpost.hp });
      const squads = await squadronsOf(db, [row.garrison_fleet_id!]);
      expect(sys.ships().filter((ship) => ship.wreckFleetId === row.garrison_fleet_id)).toHaveLength(squads.reduce((sum, squad) => sum + squad.count, 0));
    }
    const row = rows[0];
    const rival = row.rival_key;
    if (!isNpcFactionKey(rival) || !isNpcFactionKey(row.faction_key)) throw new Error('据点缺少边境对手');
    const fleetId = row.garrison_fleet_id!;
    let sys = game.universe.activate(row.system_id);
    let body = structure(sys, row.id)!;
    const player = await makePlayer(game, '边境攻势', rival, { skills: 'starter' });
    const spawn = () => sys.spawnShip({ shipType: 'tieduo', modules: [], pos: { ...body.pos, x: body.pos.x + 8_000 }, owner: player.characterId, side: 'player', isPlayerShip: true });
    let pilot = spawn();
    const guard = sys.ships().find((ship) => ship.wreckFleetId === fleetId)!;
    const strength = async (id: number) => (await squadronsOf(db, [id])).reduce((sum, squad) => sum + squad.count, 0);
    const startStrength = await strength(fleetId);
    expect(sys.structures.damage(sys, pilot, pilot.id, body, { ...blow, kin: 20_000 }, new Set())).toBeGreaterThan(0);
    sys.step(0);
    expect(sys.ai.squadrons.get(guard.squadronId!)?.order).toEqual({ kind: 'attack', targetId: pilot.id });
    dealDamage(sys, pilot, pilot.id, guard, blow, new Set());
    sys.step(0);
    await service().tick();
    const damaged = (await outpostById(db, row.id))!.hp!;
    expect(damaged.shield).toBeLessThan(body.hpMax.shield);
    expect(await strength(fleetId)).toBe(startStrength - 1);

    game.universe.removeSystem(row.system_id);
    sys = game.universe.activate(row.system_id);
    body = structure(sys, row.id)!;
    expect(body.hp).toEqual(damaged);
    expect(sys.ships().filter((ship) => ship.wreckFleetId === fleetId)).toHaveLength(startStrength - 1);
    now += (pack.npcArmy.outpost.rebuildS / 2 + pack.structure.aggressionWindowS) * 1_000;
    await service().tick();
    expect(body.hp).toEqual(body.hpMax);

    const ai = strategyAiOf(game).service;
    const board = warOf(game).taskBoard;
    ai.hooks.campaignRand = () => 0;
    await ai.runCampaign(rival, row.faction_key, now);
    const campaign = (await board.query(player.characterId, {})).entries.find((entry) => entry.kind === 'borderCampaign' && entry.systemId === row.system_id)!;
    expect(campaign).toBeTruthy();
    expect(await board.join(player.characterId, { entryId: campaign.id })).toMatchObject({ joined: true });

    pilot = spawn();
    sys.structures.damage(sys, pilot, pilot.id, body, blow, new Set());
    sys.structures.damage(sys, pilot, pilot.id, body, blow, new Set());
    await service().tick();
    const destroyed = (await outpostById(db, row.id))!;
    expect(destroyed).toMatchObject({ faction_key: row.faction_key, rebuild_faction_key: rival, destroyed_at: now,
      rebuild_at: now + pack.npcArmy.outpost.rebuildS * 1_000, garrison_fleet_id: null });
    expect(structure(sys, row.id)).toBeUndefined();
    expect(await fleetById(db, fleetId)).toBeNull();
    expect((await factionOf(game).contributionOf(player.characterId)).cumulative).toBe(pack.war.contribution.outpost);
    expect(await db.query(`select status from task_board_entry where id=$1`, [campaign.id])).toEqual([{ status: 'done' }]);
    expect(await db.query(`select delta,ref_id from training_ledger where character_id=$1 and source='war'`, [player.characterId]))
      .toEqual([{ delta: 6_000, ref_id: campaign.id }]);

    await game.shutdown();
    now = destroyed.rebuild_at! - 1;
    game = makeGame();
    await game.start();
    sys = game.universe.activate(row.system_id);
    expect(structure(sys, row.id)).toBeUndefined();
    now++;
    await service().tick();
    const newPost = (await outpostById(db, row.id))!;
    expect(newPost).toMatchObject({ faction_key: rival, rival_key: row.faction_key, rebuild_at: null, hp: null });
    expect(structure(sys, row.id)).toMatchObject({ visual: `边境据点_${FACTION_NAME[rival]}`, hp: pack.npcArmy.outpost.hp });
    const rebuilt = await fleetById(db, newPost.garrison_fleet_id!);
    expect(rebuilt).toMatchObject({ owner_id: encodeFleetOwner({ type: 'npcFaction', faction: rival }).ownerId, system_id: row.system_id });
    expect(sys.ships().filter((ship) => ship.wreckFleetId === rebuilt!.id).length).toBeGreaterThan(0);

    const quiet = rows.find((outpost) => outpost.faction_key !== row.faction_key && outpost.faction_key !== rival)!;
    const attacker = quiet.rival_key;
    const defender = quiet.faction_key;
    if (!isNpcFactionKey(attacker) || !isNpcFactionKey(defender)) throw new Error('据点缺少交战势力');
    const quietSystem = game.universe.activate(quiet.system_id);
    const restartedAi = strategyAiOf(game).service;
    restartedAi.hooks.campaignRand = () => 0;
    expect(await restartedAi.runCampaign(attacker, defender, now)).toMatchObject({ win: true });
    const dueAt = (await outpostById(db, quiet.id))?.campaign_capture_at;
    expect(dueAt).toBeGreaterThan(now);
    now = dueAt! - 1;
    await service().tick();
    expect(structure(quietSystem, quiet.id)).toBeDefined();
    now++;
    await service().tick();
    expect(structure(quietSystem, quiet.id)).toBeUndefined();
    expect(await outpostById(db, quiet.id)).toMatchObject({ destroyed_at: now, rebuild_faction_key: attacker, campaign_capture_at: null });
  } finally {
    await game.shutdown();
    await db.close();
  }
}, 30_000);
