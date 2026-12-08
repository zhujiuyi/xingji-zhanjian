import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alive } from '@xj/shared/formulas/battle';
import { MsgType } from '@xj/shared/protocol/messages';
import type { Fail } from '@xj/shared/protocol/errors';
import { openDb, type Db } from '../src/db/db';
import { addBalance } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { militaryOf } from '../src/military/index';
import { strategicOf } from '../src/strategic/index';
import { makePlayer, map, TestClient, tickN } from './gameHelpers';
import { giveRank, M3_HIRE_RANK } from './factionHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 13, 12, 0, 0);
let game: GameServer;
let db: Db;
let port: number;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  port = await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const B = () => battlesOf(game);
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 结算状态里双方的存活舰数和血量合计（除掉指挥官防御倍率 = 实时里的基础血量）。 */
function strengthOf(battleId: number) {
  const st = B().live.get(battleId)!.saved.state;
  return st.sides.map((side) => {
    let ships = 0;
    let hp = 0;
    for (const q of side.squads) {
      const k = side.forces.find((f) => f.fleetId === q.fleetId && f.ownerId === q.ownerId)!.hpK;
      ships += alive(q);
      hp += q.ships.reduce((n, h) => n + (h.s + h.a + h.h) / k, 0);
    }
    return { ships, hp };
  });
}

describe('M3 结算与实时交接', () => {
  it('handoff keeps remaining strength', async () => {
    const p = await makePlayer(game, '交接甲');
    await giveRank(game, p.characterId, M3_HIRE_RANK);
    await db.tx((q) => addBalance(q, 'character', p.characterId, 50_000_000, 'F10'));
    const F = militaryOf(game).fleets;
    const f = ok(await F.recruit(p.characterId, { typeKey: 'shuttle_spear', count: 16 }));
    ok(await strategicOf(game).setOrders(p.characterId, { fleetIds: [f.id], order: { kind: 'attack', systemId: f.systemId } }));
    for (let i = 0; i < 50 && !B().battleIn(f.systemId); i++) await sleep(10);
    const b = B().battleIn(f.systemId)!;
    // 先数值结算两轮
    for (let i = 0; i < 2; i++) {
      clock += 10_000;
      await B().tick();
    }
    expect(b.mode).toBe('numeric');
    expect(b.saved.state.round).toBe(2);
    const before = strengthOf(b.id);

    // 玩家上线离站：下一次推进切到实时，双方存活和血量原样带入
    const c = await TestClient.connect(port, p.email, p.password);
    await c.waitFor((fr) => fr.type === MsgType.Welcome);
    expect((await c.request(MsgType.Undock)).type).toBe(MsgType.Ok);
    await tickN(game, 1);
    await B().tick();
    expect(b.mode).toBe('realtime');
    const sys = game.universe.systems.get(f.systemId)!;
    const rtShips = handoffOf(game).shipsOf(b.id, f.id).map((id) => sys.ship(id)!);
    expect(rtShips.length).toBe(alive(b.saved.state.sides[0].squads[0]));
    const rtHp = rtShips.reduce((n, s) => n + s.hp.shield + s.hp.armor + s.hp.structure, 0);
    expect(rtShips.length).toBe(before[0].ships);
    expect(Math.abs(rtHp - before[0].hp)).toBeLessThan(1);
    // 交战信标；在场玩家可以直接指挥自己的舰队（中队所有者是玩家）
    expect([...sys.entities.values()].some((e) => e.kind === 'beacon' && e.name.startsWith('交战'))).toBe(true);
    expect(sys.ai.info().some((sq) => sq.owner === p.characterId && sq.side === 'player')).toBe(true);

    // 实时打 5 s，同步回结算状态
    for (let i = 0; i < 5; i++) {
      await tickN(game, 1);
      clock += 1_000;
      await B().tick();
    }
    expect(B().live.has(b.id)).toBe(true);
    const mid = strengthOf(b.id);
    const liveIds = handoffOf(game).shipsOf(b.id, f.id).filter((id) => sys.ship(id));
    expect(mid[0].ships).toBe(liveIds.length);
    const midHp = liveIds.reduce((n, id) => n + sys.ship(id)!.hp.shield + sys.ship(id)!.hp.armor + sys.ship(id)!.hp.structure, 0);
    expect(Math.abs(midHp - mid[0].hp)).toBeLessThan(1);

    // 玩家下线：连续 60 s 没有玩家在太空中，收回为数值结算，存活和血量不变
    c.close();
    for (let i = 0; i < 50 && game.sessions.has(p.characterId); i++) await sleep(10);
    expect(game.sessions.has(p.characterId)).toBe(false);
    clock += NO_PLAYER_MS;
    await B().tick();
    expect(b.mode).toBe('numeric');
    expect(handoffOf(game).shipsOf(b.id, f.id)).toEqual([]);
    const back = strengthOf(b.id);
    expect(back[0].ships).toBe(mid[0].ships);
    expect(Math.abs(back[0].hp - mid[0].hp)).toBeLessThan(1);

    // 打完：战报模式为混合
    for (let i = 0; i < 200 && B().live.has(b.id); i++) {
      clock += 10_000;
      await tickN(game, 1);
      await B().tick();
    }
    expect(B().live.has(b.id)).toBe(false);
    const [r] = await B().reportList(p.characterId);
    expect(r.mode).toBe('mixed');
  });
});
