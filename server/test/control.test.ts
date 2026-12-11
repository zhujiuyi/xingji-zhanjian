import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FactionKey } from '@xj/shared/config/types';
import {
  SECURITY_RESTORE_MS,
  effectiveSecurity,
  recoveryOnChange,
  securityBandOf,
  securityForController,
  systemSecurityBase,
} from '@xj/shared/formulas/control';
import { playerFactionKey, type PolityKey } from '@xj/shared/nation/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { PlanetTerritoryInfo, TerritoryUpdatePayload } from '@xj/shared/territory/types';
import type { SystemDef } from '@xj/shared/world/starMap';
import { colonyOf } from '../src/colony/index';
import { openDb, type Db } from '../src/db/db';
import { GameServer } from '../src/game';
import { missionsOf } from '../src/missions/index';
import type { M6Events } from '../src/services';
import { controlOf, territoryOf, type ControlUpdate } from '../src/territory/index';
import { stationLordOf } from '../src/universe/lordTax';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

const HOUR = 3600_000;
let clock = Date.UTC(2026, 11, 16, 12, 0, 0);
let game: GameServer;
let db: Db;
let port = 0;
const newGame = () => new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(7), log: () => {}, now: () => clock });
beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = newGame();
  port = await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const C = () => controlOf(game);
const PF1 = playerFactionKey(1);
const zoneOf = (s: SystemDef) => map.regions[s.regionId].zone;
const systems = Object.values(map.systems);
/** 改一颗星球的控制者并提交、发布 */
async function setCtl(planetId: number, to: PolityKey | null, reason: M6Events['controlChanged']['reason'] = 'gm'): Promise<ControlUpdate> {
  const u = await db.tx((q) => C().setPlanetController(q, planetId, to, reason));
  C().publish(u);
  return u;
}
const events: M6Events['controlChanged'][] = [];

describe('M6 领土控制层与安全等级', () => {
  it('world init backfills controllers idempotently', async () => {
    game.events.on('controlChanged', (e) => void events.push(e));
    // 开服补写：每颗星球 controller_key = 开服归属，controlled_at = 开服时刻
    const rows = await db.query<{ planet_id: number; faction_key: string | null; controller_key: string | null; controlled_at: number | null }>(
      `select planet_id, faction_key, controller_key, controlled_at from planet_state`,
    );
    expect(rows.length).toBe(Object.keys(map.planets).length);
    expect(rows.every((r) => r.controller_key === r.faction_key && Number(r.controlled_at) === clock)).toBe(true);
    expect(C().initialized).toBe(true);
    // 再调一次不补写；模拟 M5 存档（控制者列为空）：重启后补写，已变更的控制者不被覆盖
    await territoryOf(game).ensureInitialized();
    const sys = systems.find((s) => zoneOf(s) === 'fief' && s.planetIds.length >= 2)!;
    const moved = sys.planetIds.find((p) => p !== sys.capitalPlanetId)!;
    await setCtl(moved, 'yaoguang');
    await db.query(`update planet_state set controller_key = null, controlled_at = null where planet_id <> $1`, [moved]);
    // 补写前读库按开服归属回答
    expect((await C().planetQ(db, sys.capitalPlanetId))?.controller).toBe(sys.faction);
    await game.shutdown();
    clock += HOUR;
    game = newGame();
    port = await game.start();
    expect(controlOf(game).lastBackfill).toBe(rows.length - 1);
    const [{ n }] = await db.query<{ n: number }>(`select count(*)::int as n from planet_state where controlled_at is null or (controller_key is distinct from faction_key and planet_id <> $1)`, [moved]);
    expect(n).toBe(0);
    expect(controlOf(game).planetController(moved)).toBe('yaoguang');
    // 补写不重复：再启动一次补写 0 行；M5 开服补生成没有重做（星球状态行数不变）
    await game.shutdown();
    game = newGame();
    port = await game.start();
    expect(controlOf(game).lastBackfill).toBe(0);
    expect(territoryOf(game).fiefs.lastInit).toBeNull();
    const [{ c }] = await db.query<{ c: number }>(`select count(*)::int as c from planet_state`);
    expect(c).toBe(rows.length);
    game.events.on('controlChanged', (e) => void events.push(e));
    await setCtl(moved, sys.faction);
  });

  it('control follows capital planet', async () => {
    // 星域首府星系（封地区），至少两颗星球
    const sys = systems.find((s) => zoneOf(s) === 'fief' && s.isRegionCapital && s.planetIds.length >= 2 && s.stationIds.length > 0)!;
    const origin = sys.faction!;
    const other = sys.planetIds.find((p) => p !== sys.capitalPlanetId)!;
    const stationId = sys.stationIds[0];
    expect(missionsOf(game).areaTiers(stationId).length).toBeGreaterThan(0);
    const agents0 = await db.tx((q) => missionsOf(game).ensureAgents(q, stationId));
    expect(agents0.length).toBeGreaterThan(0);
    expect(agents0.every((a) => a.faction_key === origin)).toBe(true);
    const p = await makePlayer(game, '观察者');
    const cl = await TestClient.connect(port, p.username, p.password);
    await cl.request(MsgType.PlanetInfoQuery, { planetId: other });
    events.length = 0;

    // 非首府星球易主：星系、星域不变
    let push = cl.waitNext((f) => f.type === MsgType.TerritoryUpdate);
    const u1 = await setCtl(other, PF1, 'capture');
    expect(u1.events.map((e) => e.level)).toEqual(['planet']);
    expect(((await push).payload as TerritoryUpdatePayload).planetIds).toEqual([other]);
    expect(C().planetController(other)).toBe(PF1);
    expect(C().systemController(sys.id)).toBe(origin);
    expect(C().regionController(sys.regionId)).toBe(origin);

    // 首府星球易主：星系和星域一起转移，事件三条，推送带整个星域的星球
    push = cl.waitNext((f) => f.type === MsgType.TerritoryUpdate);
    const u2 = await setCtl(sys.capitalPlanetId, PF1, 'capture');
    expect(u2.events.map((e) => [e.level, e.targetId, e.from, e.to])).toEqual([
      ['planet', sys.capitalPlanetId, origin, PF1],
      ['system', sys.id, origin, PF1],
      ['region', sys.regionId, origin, PF1],
    ]);
    const payload = (await push).payload as TerritoryUpdatePayload;
    expect(payload.changed).toEqual(['fiefs']);
    const regionPlanets = map.regions[sys.regionId].systemIds.flatMap((sid) => map.systems[sid].planetIds);
    expect(new Set(payload.planetIds)).toEqual(new Set(regionPlanets));
    await new Promise((r) => setImmediate(r));
    expect(events.map((e) => e.level)).toEqual(['planet', 'planet', 'system', 'region']);
    expect(C().systemController(sys.id)).toBe(PF1);
    expect(C().regionController(sys.regionId)).toBe(PF1);
    expect(C().info('region', sys.regionId)).toMatchObject({ controller: PF1, since: clock, origin });
    expect((await C().regionQ(db, sys.regionId))?.controller).toBe(PF1);
    expect(C().systemsOf(PF1)).toEqual([sys.id]);
    expect(C().planetsOf(PF1)).toEqual([other, sys.capitalPlanetId].sort((a, b) => a - b));
    expect(await C().planetsOfQ(db, PF1)).toEqual(C().planetsOf(PF1));

    // 易主只发生一次：同一控制者再设是空操作（不写、不发、不推送）
    const n = cl.frames.length;
    const u3 = await setCtl(sys.capitalPlanetId, PF1, 'capture');
    expect(u3.events).toEqual([]);
    await new Promise((r) => setTimeout(r, 50));
    expect(cl.frames.slice(n).some((f) => f.type === MsgType.TerritoryUpdate)).toBe(false);

    // 归属读取改走控制层：殖民地领主、任务代理人、领主税、星球信息
    const lord = await db.tx((q) => colonyOf(game).hooks.planetLord(q, sys.capitalPlanetId));
    expect(lord).toMatchObject({ kind: 'npcDirect', faction: PF1, corpId: null, nobleId: null });
    const info = (await cl.request(MsgType.PlanetInfoQuery, { planetId: sys.capitalPlanetId })).payload as PlanetTerritoryInfo;
    expect(info).toMatchObject({ faction: null, holder: null, fiefId: null, lords: [] });
    expect(missionsOf(game).areaTiers(stationId)).toEqual([]);
    expect(await db.tx((q) => missionsOf(game).ensureAgents(q, stationId))).toEqual([]);
    expect(await db.tx((q) => stationLordOf(game, q, stationId))).toBeNull();
    // 另一个 NPC 势力控制：代理人换成新控制者的（原势力的代理人不再出现）
    const npc2: FactionKey = origin === 'yaoguang' ? 'nomos' : 'yaoguang';
    await setCtl(sys.capitalPlanetId, npc2, 'borderCampaign');
    const agents2 = await db.tx((q) => missionsOf(game).ensureAgents(q, stationId));
    expect(agents2.length).toBeGreaterThan(0);
    expect(agents2.every((a) => a.faction_key === npc2)).toBe(true);
    expect((await db.tx((q) => colonyOf(game).hooks.planetLord(q, sys.capitalPlanetId))).faction).toBe(npc2);
    cl.close();

    // 锁定：新手星系、万象星域的控制权永远不变
    const newbie = systems.find((s) => s.isNewbie)!;
    const wanxiang = systems.find((s) => zoneOf(s) === 'wanxiang')!;
    await expect(db.tx((q) => C().setPlanetController(q, newbie.capitalPlanetId, PF1, 'gm'))).rejects.toThrow(/锁定/);
    await expect(db.tx((q) => C().setPlanetController(q, wanxiang.capitalPlanetId, 'xuanqiong', 'gm'))).rejects.toThrow(/锁定/);

    // 还原：原势力收复首府 → 收复保持 72 小时（清掉保持，免得影响后面）
    await setCtl(sys.capitalPlanetId, origin);
    await setCtl(other, origin);
    expect(C().regionController(sys.regionId)).toBe(origin);
    expect(C().securityInfo(sys.id)).toMatchObject({ security: 0.2, restoreAt: clock + 72 * HOUR });
    await db.query(`delete from system_security_recovery`);
    await C().reload();
    expect(C().securityOf(sys.id)).toBe(sys.security);
  });

  it('security band per 5.6', async () => {
    // 星图原值与档位一致（5.1）；原势力控制时等于原值
    for (const s of systems) {
      expect(securityBandOf(s.security)).toBe(s.band);
      expect(securityForController(systemSecurityBase(map, s.id), s.faction)).toBe(s.security);
      expect(C().securityOf(s.id)).toBe(s.security);
    }
    const core = systems.find((s) => zoneOf(s) === 'core' && !s.isCapital && !s.isNewbie && s.security === 0.9)!;
    const fief4 = systems.find((s) => zoneOf(s) === 'fief' && s.security === 0.4)!;
    const wild = systems.find((s) => zoneOf(s) === 'nearWild')!;
    const otherNpc = (f: FactionKey | null): FactionKey => (f === 'yaoguang' ? 'nomos' : 'yaoguang');
    const base = (s: SystemDef) => systemSecurityBase(map, s.id);
    // 另一个 NPC 势力夺取 → 低安 0.2；玩家势力 → 0.0；无主 → 0.0；效忠军团以 NPC 名义占领无主星系 → 仍为 0.0
    expect(securityForController(base(core), otherNpc(core.faction))).toBe(0.2);
    expect(securityForController(base(fief4), otherNpc(fief4.faction))).toBe(0.2);
    expect(securityForController(base(core), PF1)).toBe(0);
    expect(securityForController(base(core), null)).toBe(0);
    expect(securityForController(base(wild), 'xuanqiong')).toBe(0);
    // 新手星系、万象：锁定为原值
    const newbie = systems.find((s) => s.isNewbie)!;
    expect(securityForController(base(newbie), PF1)).toBe(1);

    // 服务：首府易主后 securityOf / securityInfo / securityQ 跟着变；非首府星球不影响
    const nonCap = core.planetIds.find((p) => p !== core.capitalPlanetId);
    if (nonCap != null) {
      await setCtl(nonCap, PF1);
      expect(C().securityOf(core.id)).toBe(0.9);
    }
    await setCtl(core.capitalPlanetId, otherNpc(core.faction), 'borderCampaign');
    expect(C().securityInfo(core.id)).toEqual({ systemId: core.id, security: 0.2, band: 'low', base: 0.9, restoreAt: null });
    await setCtl(core.capitalPlanetId, PF1, 'capture');
    expect(C().securityInfo(core.id)).toMatchObject({ security: 0, band: 'null', restoreAt: null });
    expect(await C().securityQ(db, core.id)).toBe(0);
    await setCtl(wild.capitalPlanetId, 'xuanqiong', 'expansion');
    expect(C().securityOf(wild.id)).toBe(0);
    await setCtl(wild.capitalPlanetId, null);
    // 进入星系的安全值随控制者变化
    // （SystemEnter 负载由 controlOf(game).securityInfo 算，见 game.ts systemEnterPayload）
    await setCtl(core.capitalPlanetId, otherNpc(core.faction), 'borderCampaign');
    expect(C().securityInfo(core.id).band).toBe('low');
    if (nonCap != null) await setCtl(nonCap, core.faction);
  });

  it('recaptured system restores after 72h', async () => {
    const core = systems.find((s) => zoneOf(s) === 'core' && !s.isCapital && !s.isNewbie && s.security === 0.9)!;
    const origin = core.faction!;
    // 上一项结束时被另一个 NPC 势力控制（0.2）；先交给玩家势力（0.0）
    await setCtl(core.capitalPlanetId, PF1, 'capture');
    expect(C().securityOf(core.id)).toBe(0);
    // 原势力收复：保持收复前的 0.0 共 72 小时
    const t0 = clock;
    const u = await setCtl(core.capitalPlanetId, origin, 'capture');
    expect(u.recovery).toEqual({ held: 0, recapturedAt: t0, restoreAt: t0 + SECURITY_RESTORE_MS });
    expect(C().securityInfo(core.id)).toEqual({ systemId: core.id, security: 0, band: 'null', base: 0.9, restoreAt: t0 + SECURITY_RESTORE_MS });
    expect(await C().securityQ(db, core.id)).toBe(0);
    clock = t0 + 71 * HOUR;
    expect(C().securityOf(core.id)).toBe(0);
    expect(await C().restoreDue()).toEqual([]);
    // 重启后保持仍在（存库）
    await game.shutdown();
    game = newGame();
    port = await game.start();
    expect(C().securityOf(core.id)).toBe(0);
    // 72 小时到：恢复原值，扫描删行并推送刷新
    const p = await makePlayer(game, '旁观者');
    const cl = await TestClient.connect(port, p.username, p.password);
    await cl.request(MsgType.PlanetInfoQuery, { planetId: core.capitalPlanetId });
    clock = t0 + 72 * HOUR;
    expect(C().securityInfo(core.id)).toEqual({ systemId: core.id, security: 0.9, band: 'high', base: 0.9, restoreAt: null });
    const push = cl.waitNext((f) => f.type === MsgType.TerritoryUpdate);
    expect(await C().restoreDue()).toEqual([core.id]);
    expect(((await push).payload as TerritoryUpdatePayload).planetIds).toEqual([...core.planetIds].sort((a, b) => a - b));
    expect(await C().restoreDue()).toEqual([]);
    cl.close();

    // 保持期内再次易主：保持清除，按新控制者算；再被收复时按当时的值保持
    const t1 = clock;
    await setCtl(core.capitalPlanetId, 'yaoguang' === origin ? 'nomos' : 'yaoguang', 'borderCampaign');
    const u2 = await setCtl(core.capitalPlanetId, origin, 'borderCampaign');
    expect(u2.recovery).toEqual({ held: 0.2, recapturedAt: t1, restoreAt: t1 + SECURITY_RESTORE_MS });
    await setCtl(core.capitalPlanetId, PF1, 'capture');
    expect(C().securityOf(core.id)).toBe(0);
    expect(await db.query(`select 1 from system_security_recovery where system_id = $1`, [core.id])).toEqual([]);
    await setCtl(core.capitalPlanetId, origin, 'treaty');

    // 纯函数口径
    const b = systemSecurityBase(map, core.id);
    expect(recoveryOnChange(b, origin, PF1, 0.9, 0)).toBeNull();
    expect(effectiveSecurity(b, origin, { held: 0.2, recapturedAt: 0, restoreAt: 10 }, 9)).toBe(0.2);
    expect(effectiveSecurity(b, origin, { held: 0.2, recapturedAt: 0, restoreAt: 10 }, 10)).toBe(0.9);
  });
});
