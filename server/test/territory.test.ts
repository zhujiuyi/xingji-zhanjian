import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FACTIONS, type FactionKey } from '@xj/shared/config/types';
import type { MyCorpView } from '@xj/shared/corp/types';
import { devZoneOf, fiefZoneCounts, initialDevLevels, worldInitQuota } from '@xj/shared/formulas/territory';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { PlanetTerritoryInfo, TerritorySettingsView } from '@xj/shared/territory/types';
import { corpOf } from '../src/corp/index';
import { openDb, type Db } from '../src/db/db';
import { addBalance } from '../src/db/repos/walletRepo';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { territoryOf } from '../src/territory/index';
import type { FiefRow } from '../src/territory/repo';
import { giveRank } from './factionHelpers';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

const clock = Date.UTC(2026, 11, 16, 12, 0, 0); // 周三
let game: GameServer;
let db: Db;
let port = 0;
const newGame = () => new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(5), log: () => {}, now: () => clock });
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = newGame();
  port = await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const T = () => territoryOf(game).fiefs;
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};
const fiefs = (faction?: FactionKey) =>
  db.query<FiefRow & { holder_id: number | null }>(`select * from fief${faction ? ' where faction_key = $1' : ''} order by id`, faction ? [faction] : []).then((rs) =>
    rs.map((r) => ({ ...r, id: Number(r.id), target_id: Number(r.target_id), holder_id: r.holder_id == null ? null : Number(r.holder_id) })),
  );

let seq = 0;
/** 男爵军团长 + 军团（玄穹） */
async function baronCorp(): Promise<{ leader: number; corpId: number; station: number }> {
  const p = await makePlayer(game, `领主${++seq}`);
  await giveRank(game, p.characterId, 3);
  await db.tx((q) => addBalance(q, 'character', p.characterId, 50_000_000, 'F10'));
  const v = ok((await corpOf(game).create(p.characterId, { name: `封地团${seq}`, ticker: `FD${seq}` })) as MyCorpView | Fail);
  const station = (await game.characterOf(p.characterId)).clone_base_station_id;
  return { leader: p.characterId, corpId: v.corp!.id, station };
}

describe('M5 领地底座与开服补生成', () => {
  it('world init assigns 70% fiefs within caps', async () => {
    // 星球状态：每颗星球一行，初始等级 = round(上限 × 区域比例)
    const [{ n }] = await db.query<{ n: number }>(`select count(*)::int as n from planet_state`);
    expect(n).toBe(Object.keys(map.planets).length);
    const sample = Object.values(map.planets).filter((p) => p.type !== 'relic');
    for (const p of [sample[0], sample[100], sample[700]]) {
      const [st] = await db.query<{ dev_pop: number; dev_ind: number; dev_res: number; dev_def: number }>(`select * from planet_state where planet_id = $1`, [p.id]);
      const exp = initialDevLevels(p.potentials, devZoneOf(map, p.systemId), pack.planetDev);
      expect({ pop: st.dev_pop, ind: st.dev_ind, res: st.dev_res, def: st.dev_def }).toEqual(exp);
      // 浓度图：每种原料 cells 格，初始值在区间内且与当前浓度相同
      const cells = await db.query<{ concentration: number; initial: number }>(`select concentration, initial_concentration as initial from planet_resource_cell where planet_id = $1`, [p.id]);
      expect(cells.length % pack.colony.extraction.cells).toBe(0);
      expect(cells.length).toBeGreaterThan(0);
      for (const c of cells) {
        expect(c.initial).toBe(c.concentration);
        expect(c.concentration).toBeGreaterThanOrEqual(pack.colony.extraction.initial.min);
        expect(c.concentration).toBeLessThanOrEqual(pack.colony.extraction.initial.max);
      }
    }

    for (const faction of FACTIONS) {
      // 贵族：按爵位分布，名字同势力不重复
      const nobles = await db.query<{ id: number; rank: number; name: string }>(`select id, rank, name from npc_noble where faction_key = $1`, [faction]);
      const byRank: Record<number, number> = {};
      for (const nb of nobles) byRank[nb.rank] = (byRank[nb.rank] ?? 0) + 1;
      expect(byRank).toEqual(pack.nobles.countByRank);
      expect(new Set(nobles.map((x) => x.name)).size).toBe(nobles.length);

      // 封地：每种封地 round(数量 × 70%) 块封给贵族
      const rows = await fiefs(faction);
      const counts = fiefZoneCounts(map, faction);
      expect(rows.length).toBe(counts.region + counts.system + counts.planet);
      const quota = worldInitQuota(counts, pack.nobles.worldInitShare);
      for (const kind of ['region', 'system', 'planet'] as const) {
        expect(rows.filter((r) => r.kind === kind && r.holder_type === 'noble').length, `${faction} ${kind}`).toBe(quota[kind]);
      }
      // 守上限、够资格；不持有自己上级封地下面的封地
      const rankOf = new Map(nobles.map((x) => [Number(x.id), x.rank]));
      const used = new Map<number, number>();
      for (const r of rows.filter((x) => x.holder_type === 'noble')) {
        expect(rankOf.get(r.holder_id!)!).toBeGreaterThanOrEqual(pack.territory.fiefs[r.kind].minRank);
        used.set(r.holder_id!, (used.get(r.holder_id!) ?? 0) + pack.territory.fiefs[r.kind].planetEquiv);
        expect(Number(r.tribute_from)).toBeGreaterThan(clock);
      }
      for (const [id, u] of used) expect(u).toBeLessThanOrEqual(pack.territory.holdingCapBase[rankOf.get(id)!]);
      const idx = await T().indexOfFaction(db, faction);
      for (const r of idx.rows.filter((x) => x.holder_type)) expect(idx.liegeOf(r)?.holder_id ?? -1).not.toBe(r.holder_id);

      // 其余没有上级覆盖的记为第一批拍品，且都能开拍
      const initial = rows.filter((r) => r.pending_source === 'initial');
      const lots = await T().auctionableFiefs(db, faction);
      expect(initial.length).toBeGreaterThan(0);
      expect(lots.filter((l) => l.pendingSource === 'initial').length).toBe(initial.length);
      expect(T().lastInit?.byFaction[faction].initialLots).toBe(initial.length);
      expect(T().lastInit?.byFaction[faction].unplaced).toBe(0);
    }
  });

  it('liege chain per hierarchy', async () => {
    // 找一块星球封地：它的星系、星域封地都由别的贵族持有
    const rows = await fiefs('xuanqiong');
    const idx = await T().indexOfFaction(db, 'xuanqiong');
    const planet = rows.find((r) => {
      if (r.kind !== 'planet' || r.holder_type !== 'noble') return false;
      const s = map.systems[map.planets[r.target_id].systemId];
      const sf = idx.get('system', s.id)!;
      const rf = idx.get('region', s.regionId)!;
      return sf.holder_type === 'noble' && rf.holder_type === 'noble' && sf.holder_id !== r.holder_id && rf.holder_id !== sf.holder_id;
    })!;
    expect(planet).toBeTruthy();
    const sys = map.systems[map.planets[planet.target_id].systemId];
    const sf = idx.get('system', sys.id)!;
    const rf = idx.get('region', sys.regionId)!;
    const chain = await T().liegeChain(db, planet);
    expect(chain.map((c) => `${c.lord.type}:${c.lord.id}`)).toEqual([`noble:${sf.holder_id}`, `noble:${rf.holder_id}`, 'faction:0']);
    expect(idx.vassalsOf(sf).map((v) => v.id)).toContain(planet.id);

    // 星球信息：直接持有者 + 上级链到势力
    const info = (await T().planetInfo(db, planet.target_id))!;
    expect(info.holder).toMatchObject({ type: 'noble', id: planet.holder_id });
    expect(info.lords.map((l) => `${l.type}:${l.id}`)).toEqual([`noble:${sf.holder_id}`, `noble:${rf.holder_id}`, 'faction:0']);
    expect(info.levels).toEqual(initialDevLevels(map.planets[planet.target_id].potentials, 'fief', pack.planetDev));

    // 星系封地易主给玩家军团：星系里没单独封出的星球归军团直接持有（拍板 2），已封出的星球领主改向军团纳贡
    const c = await baronCorp();
    const ch = await db.tx((q) => T().assignFief(q, sf.id, { type: 'corp', id: c.corpId }, 'gm'));
    T().publish([ch]);
    expect((await T().liegeChain(db, planet)).map((x) => `${x.lord.type}:${x.lord.id}`)).toEqual([`corp:${c.corpId}`, `noble:${rf.holder_id}`, 'faction:0']);
    const free = sys.planetIds.find((pid) => !idx.get('planet', pid)?.holder_type);
    if (free != null) {
      const fi = (await T().planetInfo(db, free))!;
      expect(fi.holder).toMatchObject({ type: 'corp', id: c.corpId });
      expect(fi.lords.map((l) => `${l.type}:${l.id}`)).toEqual([`noble:${rf.holder_id}`, 'faction:0']);
    }
    const view = await T().territoryView(db, c.leader);
    const mine = view.fiefs.find((f) => f.id === sf.id)!;
    expect(mine).toMatchObject({ nth: 1, tributeMultiplier: 1, liege: { type: 'noble', id: rf.holder_id } });
    expect(mine.vassalFiefIds).toContain(planet.id);
    expect(view.fiefs.some((f) => f.id === planet.id && f.holder.type === 'noble')).toBe(true);

    // 星系封地失去持有者：星球改挂星域贵族
    await db.tx((q) => T().releaseFief(q, sf.id, 'gm'));
    expect((await T().liegeChain(db, planet)).map((x) => `${x.lord.type}:${x.lord.id}`)).toEqual([`noble:${rf.holder_id}`, 'faction:0']);
    expect(await T().isAuctionable(db, (await T().fiefById(db, sf.id))!)).toBe(false); // 星域仍封出，被覆盖不单独开拍
  });

  it('holding cap counts leading bids', async () => {
    const c = await baronCorp();
    expect(await T().holdingOf(db, c.corpId)).toMatchObject({ held: 0, leading: 0, cap: pack.territory.holdingCapBase[3], capFromPool: 0 });
    const lots = (await T().auctionableFiefs(db, 'xuanqiong')).filter((l) => l.fief.kind === 'planet');
    const [a, b] = lots;
    const ch = await db.tx((q) => T().assignFief(q, a.fief.id, { type: 'corp', id: c.corpId }, 'gm'));
    expect(ch).toMatchObject({ from: null, to: { type: 'corp', id: c.corpId }, reason: 'gm' });
    // 模拟一件领先中的拍品（任务 6 的托管行）
    const [lot] = await db.query<{ id: number }>(
      `insert into fief_auction (fief_id, faction_key, week, source, starts_at, ends_at, start_price, top_bid, top_bidder_type, top_bidder_id, created_at, updated_at)
       values ($1, 'xuanqiong', $2, 'initial', $2, $3, 5000, 5000, 'corp', $4, $2, $2) returning id`,
      [b.fief.id, clock, clock + 86_400_000, c.corpId],
    );
    await db.query(`insert into auction_bid (auction_id, bidder_type, bidder_id, amount, escrow, character_id, at) values ($1, 'corp', $2, 5000, 'held', $3, $4)`, [lot.id, c.corpId, c.leader, clock]);
    expect(await T().holdingOf(db, c.corpId)).toMatchObject({ held: 1, leading: 1, cap: 2 });
    expect((await T().canHold(db, c.corpId, 'planet')).ok).toBe(false);
    expect((await T().canHold(db, c.corpId, 'planet', { excludeLotId: Number(lot.id) })).ok).toBe(true);
    // 拍品进行中的封地不再出现在可开拍列表里
    expect((await T().auctionableFiefs(db, 'xuanqiong')).some((l) => l.fief.id === b.fief.id)).toBe(false);
    // 近 30 天转入贡献池 10,000 → 上限 +1
    await db.tx((q) => factionOf(game).grantContribution(q, c.leader, pack.territory.poolCapDivisor, 'mission'));
    ok(await corpOf(game).poolTransfer(c.leader, pack.territory.poolCapDivisor));
    expect(await T().holdingOf(db, c.corpId)).toMatchObject({ cap: 3, capFromPool: 1, pool30d: pack.territory.poolCapDivisor });
    expect((await T().canHold(db, c.corpId, 'planet')).ok).toBe(true);
    expect((await T().canHold(db, c.corpId, 'system')).ok).toBe(false);
  });

  it('planet info query, settings and fief return', async () => {
    const c = await baronCorp();
    const [lot] = (await T().auctionableFiefs(db, 'xuanqiong')).filter((l) => l.fief.kind === 'planet');
    const ch = await db.tx((q) => T().assignFief(q, lot.fief.id, { type: 'corp', id: c.corpId }, 'gm'));
    T().publish([ch]);
    const p = await makePlayer(game, `访客${++seq}`);

    // 网络：PlanetInfoQuery、TerritoryMapQuery
    const cl = await TestClient.connect(port, p.username, p.password);
    const info = (await cl.request(MsgType.PlanetInfoQuery, { planetId: lot.fief.target_id })).payload as PlanetTerritoryInfo;
    expect(info).toMatchObject({ planetId: lot.fief.target_id, holder: { type: 'corp', id: c.corpId, ticker: `FD${seq - 1}` }, fiefId: lot.fief.id, faction: 'xuanqiong' });
    const coreSys = Object.values(map.systems).find((s) => s.faction === 'xuanqiong' && s.isCapital)!;
    const core = (await cl.request(MsgType.PlanetInfoQuery, { planetId: coreSys.planetIds[0] })).payload as PlanetTerritoryInfo;
    expect(core).toMatchObject({ holder: null, fiefId: null, lords: [{ type: 'faction', faction: 'xuanqiong' }] });
    const mapView = (await cl.request(MsgType.TerritoryMapQuery, { regionId: map.systems[map.planets[lot.fief.target_id].systemId].regionId })).payload as {
      planets: { planetId: number; holder: { id: number } | null }[];
    };
    expect(mapView.planets.find((x) => x.planetId === lot.fief.target_id)?.holder?.id).toBe(c.corpId);
    cl.close();

    // 领地仓库：要在有办公室的空间站（创建军团时在所在空间站开了办公室）
    const other = Number(Object.keys(map.stations).find((id) => Number(id) !== c.station));
    expect(await T().updateSettings(c.leader, { warehouse: { stationId: other, division: 2 } })).toMatchObject({ code: 'INVALID_INPUT' });
    const s = ok((await T().updateSettings(c.leader, { warehouse: { stationId: c.station, division: 2 }, marketSurcharge: 0.02, colonyAccess: 'faction' })) as TerritorySettingsView | Fail);
    expect(s).toMatchObject({ warehouse: { stationId: c.station, division: 2 }, marketSurcharge: 0.02, colonyAccess: 'faction' });
    expect((await T().warehouseOf(db, c.corpId))?.hangarDivisionId).toBeGreaterThan(0);
    expect(await T().updateSettings(c.leader, { marketSurcharge: 0.5 })).toMatchObject({ code: 'INVALID_INPUT' });
    // 非军团长不能退还
    expect(await T().returnFief(p.characterId, lot.fief.id)).toMatchObject({ code: 'INVALID_INPUT' });

    expect(await corpOf(game).disband(c.leader, false)).toBeNull();
    expect(await T().returnFief(c.leader, lot.fief.id)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'corpDisbanding' } });
    expect(await T().fiefById(db, lot.fief.id)).toMatchObject({ holder_type: 'corp', holder_id: c.corpId });
    expect(await corpOf(game).disband(c.leader, true)).toBeNull();

    // 主动退还：失去持有者，待开拍来源 returned，重新可开拍
    const got: string[] = [];
    game.events.on('fiefChanged', (e) => {
      got.push(`${e.fiefId}:${e.reason}:${e.to?.type ?? 'none'}`);
    });
    ok(await T().returnFief(c.leader, lot.fief.id));
    const f = (await T().fiefById(db, lot.fief.id))!;
    expect(f).toMatchObject({ holder_type: null, holder_id: null, pending_source: 'returned' });
    expect(got).toEqual([`${lot.fief.id}:returned:none`]);
    expect((await T().auctionableFiefs(db, 'xuanqiong')).find((l) => l.fief.id === lot.fief.id)?.pendingSource).toBe('returned');
    expect(await T().holdingOf(db, c.corpId)).toMatchObject({ held: 0 });
    expect(await T().returnFief(c.leader, lot.fief.id)).toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('world init runs once across restart', async () => {
    const count = async () =>
      (await db.query<{ a: number; b: number; c: number; d: number }>(
        `select (select count(*)::int from planet_state) as a, (select count(*)::int from planet_resource_cell) as b, (select count(*)::int from npc_noble) as c, (select count(*)::int from fief) as d`,
      ))[0];
    const before = await count();
    const holders = (await fiefs()).map((r) => `${r.id}:${r.holder_type}:${r.holder_id}`);
    await game.shutdown();
    game = newGame();
    port = await game.start();
    await territoryOf(game).ensureInitialized();
    expect(territoryOf(game).fiefs.lastInit).toBeNull();
    expect(await count()).toEqual(before);
    expect((await fiefs()).map((r) => `${r.id}:${r.holder_type}:${r.holder_id}`)).toEqual(holders);
    expect(before.c).toBe(FACTIONS.length * Object.values(pack.nobles.countByRank).reduce((a, b) => a + b, 0));
  });
});
