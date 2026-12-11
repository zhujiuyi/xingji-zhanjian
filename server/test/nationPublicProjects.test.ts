import { afterAll, beforeAll, expect, it } from 'vitest';
import type { FactionView } from '@xj/shared/faction/types';
import { fundedBuildTime, researchDataFunding } from '@xj/shared/formulas/nation';
import type { FusionListView } from '@xj/shared/nation/fusion';
import type { NationPoolLedgerView, NationUpdatePayload, NationView } from '@xj/shared/nation/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { DEV_DIRECTIONS, type PlanetDevelopResult, type PlanetDevListView } from '@xj/shared/territory/types';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { nationOf } from '../src/nation/index';
import type { ReplicaProjectView } from '../src/nation/replica';
import { putIntoWarehouse } from '../src/nation/treasuryRepo';
import { territoryOf } from '../src/territory/index';
import { map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { foundNation, joinVassal } from './warHelpers';

let db: Db;
let game: GameServer;
let port: number;
let clock = Date.UTC(2026, 11, 22, 12);

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(74), log: () => {}, now: () => clock });
  port = await game.start();
});

afterAll(async () => {
  await game.shutdown();
  await db.close();
});

async function request<T>(client: TestClient, type: MsgType, payload?: unknown): Promise<T> {
  const reply = await client.request(type, payload);
  expect(reply.type, JSON.stringify(reply.payload)).toBe(MsgType.Ok);
  return reply.payload as T;
}

it('uses public contributions for faction research and infrastructure through game messages', async () => {
  const initialPool = 20_000;
  const faction = await foundNation(game, (elapsed) => { clock += elapsed; }, { pool: initialPool });
  const officer = await joinVassal(game, faction, { rank: 5 });
  const service = nationOf(game).service;
  const stationId = service.warehouseStationOf(service.byId(faction.id)!)!;
  const put = (typeKey: string, quantity: number) => db.tx((q) => putIntoWarehouse(q, { factionId: faction.id, stationId },
    { type_key: typeKey, packaged: false, bound: false }, quantity, true, 'GM', null, clock));
  const leaderClient = await TestClient.connect(port, faction.corp.username, faction.corp.password, pack.version);
  const officerClient = await TestClient.connect(port, officer.username, officer.password, pack.version);
  const cfg = pack.nation.publicProjects;

  try {
    for (const post of ['tech', 'treasury', 'quartermaster']) {
      await request(leaderClient, MsgType.PlayerFactionAction, { action: 'appoint', charId: officer.leader, post });
    }
    const charBefore = await request<FactionView>(officerClient, MsgType.FactionQuery);
    const hull = 'fusion_chenjia';
    const [first, second] = pack.fusion!.designs[hull].components;
    const funding = researchDataFunding(cfg, 2_000);
    const replica = await request<ReplicaProjectView>(officerClient, MsgType.PlayerFactionAction, { action: 'replicaStart', shipType: first.hull, useContributionPool: true });
    const other = await request<ReplicaProjectView>(officerClient, MsgType.PlayerFactionAction, { action: 'replicaStart', shipType: second.hull });
    expect(replica.data.need).toBe(funding.remaining);
    expect(other.data.need).toBe(2_000);
    for (const project of [replica, other]) {
      await put(`research_data_${project.sourceFaction}`, project.data.need);
      await put('precision_instrument', project.instruments.need);
      expect(await request<ReplicaProjectView>(officerClient, MsgType.PlayerFactionAction, { action: 'replicaInvest', projectId: project.id })).toMatchObject({ status: 'done' });
    }
    const fusion = await request<FusionListView>(officerClient, MsgType.PlayerFactionAction, { action: 'fusionList' });
    const design = fusion.projects.find((project) => project.hull === hull)!;
    expect(design.poolCost).toBe(2 * researchDataFunding(cfg, 1_000).points);
    for (const material of design.materials) await put(material.typeKey, material.fundedNeed);
    const result = await request<{ blueprintItemId: number }>(officerClient, MsgType.PlayerFactionAction,
      { action: 'fusionResearch', hull, originalIds: design.originals.map((original) => original.itemId), useContributionPool: true });
    expect(await db.query(`select owner_type,owner_id,bound,replica_of from item where id=$1`, [result.blueprintItemId]))
      .toEqual([{ owner_type: 'playerFaction', owner_id: faction.id, bound: true, replica_of: faction.key }]);

    const territory = await request<PlanetDevListView>(officerClient, MsgType.PlanetDevQuery, { scope: 'nation' });
    const planet = territory.planets.find((row) => row.planetId === faction.planet.id)!;
    const direction = DEV_DIRECTIONS.find((dir) => planet.nextCost[dir])!;
    const cost = planet.nextCost[direction]!;
    const mid = pack.planetDev.midItems[0];
    await put(cost.specialItem, cost.specialQty);
    await put(mid, cost.midQty);
    await db.tx((q) => addBalance(q, 'playerFaction', faction.id, cost.coins, 'F10', undefined, clock));
    const treasuryBefore = Number(await balanceOf(db, 'playerFaction', faction.id));
    const developed = await request<PlanetDevelopResult>(officerClient, MsgType.PlanetDevelop,
      { planetId: planet.planetId, direction, midItems: { [mid]: cost.midQty }, targetLevel: cost.targetLevel, useContributionPool: true });
    const project = developed.planet.project!;
    expect(project.endsAt - project.startedAt).toBe(fundedBuildTime(cfg, cost.buildTimeS) * 1000);
    expect(Number(await balanceOf(db, 'playerFaction', faction.id))).toBe(treasuryBefore - cost.coins);

    const yard = pack.structureTypes[pack.nation.superShipyardStructureType];
    const kitId = await put(yard.kitItem, 1);
    expect((await request<NationView>(leaderClient, MsgType.NationQuery)).superShipyardKit).toEqual({ itemId: kitId, source: 'warehouse' });
    const installed = await request<NationView>(leaderClient, MsgType.PlayerFactionAction, { action: 'superShipyard', itemId: kitId, useContributionPool: true });
    expect(installed.superShipyard).toEqual({ state: 'deploying', endsAt: clock + fundedBuildTime(cfg, yard.deployTimeS) * 1000 });
    expect(await db.query('select id from item where id=$1', [kitId])).toEqual([]);

    const ledger = await request<NationPoolLedgerView>(officerClient, MsgType.NationTreasury, { action: 'poolLedger' });
    const expectedDebits = [
      { refType: 'superShipyard', refId: faction.core, deltaAvailable: -cfg.superShipyardPoints },
      { refType: 'planetDev', refId: project.id, deltaAvailable: -cost.specialQty * cfg.pointsPerDevelopmentMaterial },
      { refType: 'fusion', refId: result.blueprintItemId, deltaAvailable: -design.poolCost },
      { refType: 'replica', refId: replica.id, deltaAvailable: -funding.points },
    ];
    expect(ledger.entries.filter((entry) => entry.source === 'factionPool')).toMatchObject(expectedDebits.map((entry) => ({ ...entry, deltaCumulative: 0 })));
    expect(ledger.available).toBe(initialPool + expectedDebits.reduce((total, entry) => total + entry.deltaAvailable, 0));
    expect((await request<FactionView>(officerClient, MsgType.FactionQuery)).contribution).toEqual(charBefore.contribution);

    const changed = (frame: { type: MsgType; payload?: unknown }) => frame.type === MsgType.NationUpdate
      && (frame.payload as NationUpdatePayload).changed.includes('development');
    await officerClient.waitFor(changed);
    const seen = officerClient.frames.length;
    clock = project.endsAt;
    expect(await territoryOf(game).planetDev!.completeDue(clock)).toBe(1);
    await officerClient.waitFor(changed, 5000, seen);
    const complete = await request<PlanetDevListView>(officerClient, MsgType.PlanetDevQuery, { planetId: planet.planetId });
    expect(complete.planets[0]).toMatchObject({ levels: { [direction]: cost.targetLevel }, project: null });
  } finally {
    leaderClient.close();
    officerClient.close();
  }
});
