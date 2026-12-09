import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { playerStationIdOf } from '@xj/shared/formulas/structure';
import { openDb, type Db } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertSquadron } from '../src/military/fleetRepo';
import { insertFactionFleet } from '../src/military/shipyardRepo';
import { supplyFleetById } from '../src/military/supplyRepo';
import { siegeOf } from '../src/siege/index';
import { controlOf, territoryOf } from '../src/territory/index';
import { m6GmModuleOf } from '../src/tools/gmM6';
import { gmNationFound, gmShieldDown, gmSupplySet } from '../src/tools/gmWar';
import { warOf } from '../src/war/index';
import { map } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { deployFactionCore, nationWithVassalFief, startWar, type NationFixture } from './warHelpers';

let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
let game: GameServer;
let db: Db;
const adv = (ms: number) => {
  clock += ms;
};

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(37), log: () => {}, now: () => clock });
  await game.start();
  await territoryOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

let A: NationFixture;

describe('M6 GM 命令与测试辅助', () => {
  it('gm commands are claimed by the right module', () => {
    for (const c of ['nation-found', 'war-ready', 'capture-finish', 'shield-down', 'supply-set', 'notify-test', 'clock-advance']) expect(m6GmModuleOf(c)?.name).toBe('M6 战争（跨模块）');
    expect(m6GmModuleOf('war-list')?.name).toBe('外交与战争');
  });

  it('nation-found skips the 72 hour deploy', async () => {
    const d = await deployFactionCore(game);
    expect(d.endsAt - clock).toBeGreaterThan(24 * 3_600_000);
    const id = await gmNationFound(game, d.corp.leader);
    expect(id).not.toBeNull();
    expect(controlOf(game).planetController(d.planet.id)).toBe(`pf:${id}`);
  });

  it('helpers build a nation with a vassal fief and start a war', async () => {
    const r = await nationWithVassalFief(game, adv);
    A = r.nation;
    const fief = await territoryOf(game).fiefs.directHolderOfPlanet(db, r.planet.id);
    expect(fief?.holder).toEqual({ type: 'corp', id: r.vassal.corpId });
    const warId = await startWar(game, A, 'xuanqiong');
    expect(warId).toBeGreaterThan(0);
    expect(warOf(game).atWar(A.key, 'xuanqiong')).toBe(true);
  });

  it('shield-down capture-finish and supply-set', async () => {
    // 玄穹有防御开发的星球：降护盾、再以本势力名义直接攻占完成
    const S = siegeOf(game);
    const target = Object.values(map.planets).find((p) => controlOf(game).planetController(p.id) === 'xuanqiong' && S.defenseOf(p.id) != null)!;
    expect(target).toBeDefined();
    expect(await gmShieldDown(game, target.id)).toBe(true);
    expect(S.shieldUpNow(target.id)).toBe(false);
    expect(await S.finishCapture(target.id, A.key)).toBe(true);
    expect(controlOf(game).planetController(target.id)).toBe(A.key);
    // 补给值
    const fleetId = await db.tx(async (q) => {
      const id = await insertFactionFleet(q, { factionId: A.id, name: 'GM 补给测试', systemId: A.planet.systemId, stationId: playerStationIdOf(A.core), at: clock });
      await insertSquadron(q, { fleetId: id, typeKey: 'shuttle_spear', count: 1, at: clock });
      return id;
    });
    await gmSupplySet(game, fleetId, 30);
    expect((await supplyFleetById(db, fleetId))?.supply).toBeCloseTo(0.3, 9);
  });
});
