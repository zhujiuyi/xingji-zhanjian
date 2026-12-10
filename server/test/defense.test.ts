import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { strategicDistances } from '@xj/shared/formulas/strategic';
import type { Delegation, FleetInfo } from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { openDb, type Db } from '../src/db/db';
import { addBalance } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { NpcAi } from '../src/ai/npcAi';
import { battlesOf } from '../src/battle/index';
import { militaryOf } from '../src/military/index';
import { socialOf } from '../src/social/index';
import { strategicOf } from '../src/strategic/index';
import { structuresOf } from '../src/structure/index';
import { insertRow, updateRow } from '../src/structure/repo';
import { defaultSettings } from '../src/structure/structureService';
import { makePlayer, map } from './gameHelpers';
import { giveRank, M3_HIRE_RANK } from './factionHelpers';
import { pack, seededRng } from './helpers';
import { baronCorp } from './territoryHelpers';

let clock = Date.UTC(2026, 11, 14, 12, 0, 0);
let game: GameServer;
let db: Db;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const M = () => militaryOf(game);
const S = () => strategicOf(game);
const B = () => battlesOf(game);
const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as T;
};
const isFail = (r: unknown): r is Fail => !!r && typeof r === 'object' && 'code' in (r as object);
let seq = 0;
async function player() {
  const name = `守将${++seq}`;
  const p = await makePlayer(game, name);
  await giveRank(game, p.characterId, M3_HIRE_RANK);
  await db.tx((q) => addBalance(q, 'character', p.characterId, 50_000_000, 'F10'));
  return { id: p.characterId, name };
}
const fleetOf = async (charId: number, id: number): Promise<FleetInfo> => (await M().fleets.overview(charId)).fleets.find((f) => f.id === id)!;
async function advance(pred: () => Promise<boolean>, n = 300) {
  for (let i = 0; i < n && !(await pred()); i++) {
    clock += 10_000;
    await S().advance();
    await B().tick();
  }
}
const nearestLow = (from: number) =>
  [...strategicDistances(map, from).entries()].filter(([s]) => map.systems[s].band === 'low').sort((x, y) => x[1] - y[1] || x[0] - y[0])[0][0];

describe('M3 防御预案与授权', () => {
  it('command requires presence or delegation', async () => {
    const a = await player();
    const b = await player();
    const f = ok(await M().fleets.recruit(a.id, { typeKey: 'shuttle_spear', count: 2 }));
    const next = map.gates[map.systems[f.systemId].gateIds[0]].destSystemId;
    // 没有授权：不能下令，实时也不能指挥
    expect(isFail(await S().setOrders(b.id, { fleetIds: [f.id], order: { kind: 'move', systemId: next } }))).toBe(true);
    expect(NpcAi.canCommand(b.id, a.id)).toBe(false);
    // 守备官：防御指令可以，进攻不行；实时指挥可以；共享视野
    // M4 任务 13：授权前提是双方互标友好
    expect((await M().delegation.grant(a.id, { granteeName: b.name, preset: 'guard' })) as unknown as { code: string }).toMatchObject({ code: 'NO_PERMISSION' });
    ok(await socialOf(game).edit(a.id, { owner: 'self', targetType: 'character', targetId: b.id, tag: 'friendly' }));
    ok(await socialOf(game).edit(b.id, { owner: 'self', targetType: 'character', targetId: a.id, tag: 'friendly' }));
    const d = ok<Delegation>(await M().delegation.grant(a.id, { granteeName: b.name, preset: 'guard', durationMs: 8 * 3_600_000 }));
    // M5 任务 13：守备官模板加“建筑操作”
    expect(d.permissions).toEqual(['vision', 'viewPlans', 'editPlans', 'defense', 'realtime', 'structure']);
    ok(await S().setOrders(b.id, { fleetIds: [f.id], order: { kind: 'move', systemId: next } }));
    expect(isFail(await S().setOrders(b.id, { fleetIds: [f.id], order: { kind: 'attack', systemId: next } }))).toBe(true);
    expect(NpcAi.canCommand(b.id, a.id)).toBe(true);
    expect((await S().visibleFor(b.id)).fleets.find((v) => v.fleetId === f.id)?.relation).toBe('friendly');
    // 授权人收到托管记录
    expect((await M().delegation.overview(a.id)).log[0]).toMatchObject({ granteeName: b.name, fleetId: f.id, action: '下达移动指令' });
    // 授权人锁定“仅本人指挥”：屏蔽授权
    ok(await M().fleets.setTactics(a.id, { fleetId: f.id, ownerOnly: true }));
    expect(isFail(await S().setOrders(b.id, { fleetIds: [f.id], order: { kind: 'retreat' } }))).toBe(true);
    ok(await M().fleets.setTactics(a.id, { fleetId: f.id, ownerOnly: false }));
    // 全权指挥可以进攻
    ok(await M().delegation.revoke(a.id, d.id));
    expect(NpcAi.canCommand(b.id, a.id)).toBe(false);
    const full = ok<Delegation>(await M().delegation.grant(a.id, { granteeName: b.name, preset: 'full', fleetIds: [f.id] }));
    ok(await S().setOrders(b.id, { fleetIds: [f.id], order: { kind: 'attack', systemId: next } }));
    // 撤销后立即失效（被授权人也可以放弃）
    ok(await M().delegation.revoke(b.id, full.id));
    expect(isFail(await S().setOrders(b.id, { fleetIds: [f.id], order: { kind: 'retreat' } }))).toBe(true);
    expect((await S().visibleFor(b.id)).fleets.find((v) => v.fleetId === f.id)?.relation ?? 'neutral').not.toBe('friendly');
  });

  it('defense plan holds out and sends reinforcements', async () => {
    const a = await player();
    const c = await player();
    const garrison = ok(await M().fleets.recruit(a.id, { typeKey: 'shuttle_spear', count: 9, name: '驻军' }));
    const reserve = ok(await M().fleets.recruit(a.id, { typeKey: 'shuttle_spear', count: 8, name: '预备队' }));
    const low = nearestLow(garrison.systemId);
    // 保存预案：驻军自动去驻守；死守；从预备队调兵
    const plan = ok(
      await M().defense.save(a.id, { systemId: low, garrisonFleetIds: [garrison.id], reinforceFleetIds: [reserve.id], retreat: 'holdOut', protectFleetIds: [] }),
    );
    expect((await M().defense.query(a.id)).map((p) => p.id)).toEqual([plan.id]);
    expect((await fleetOf(a.id, garrison.id)).orders[0]).toMatchObject({ kind: 'garrison', systemId: low });
    // 预备队先驻在相邻星系（离预案星系 1 跳）
    const near = map.systems[low].gateIds.map((g) => map.gates[g].destSystemId)[0];
    ok(await S().setOrders(a.id, { fleetIds: [reserve.id], order: { kind: 'garrison', systemId: near } }));
    await advance(async () => (await fleetOf(a.id, garrison.id)).systemId === low && (await fleetOf(a.id, garrison.id)).status === 'garrison' && (await fleetOf(a.id, reserve.id)).systemId === near && (await fleetOf(a.id, reserve.id)).status === 'garrison');
    // 敌人来进攻
    const enemy = ok(await M().fleets.recruit(c.id, { typeKey: 'shuttle_spear', count: 12 }));
    ok(await M().fleets.setTactics(c.id, { fleetId: enemy.id, tactics: { retreatAt: 1 } }));
    ok(await S().setOrders(c.id, { fleetIds: [enemy.id], order: { kind: 'attack', targetFleetId: garrison.id } }));
    await advance(async () => !!B().battleIn(low));
    // 开战：预案调动预备队
    expect((await fleetOf(a.id, reserve.id)).orders[0]).toMatchObject({ kind: 'garrison', systemId: low });
    await advance(async () => !B().battleIn(low));
    const [r] = await B().reportList(a.id);
    const rep = (await B().report(a.id, r.id))!;
    expect(rep.sides[1].fleetIds).toContain(garrison.id);
    // 驻军死守：没有触发撤退
    expect(rep.events.some((e) => e.text.includes(`舰队 #${garrison.id} 损失`))).toBe(false);
    // 增援到达后加入防守方
    expect(rep.events.some((e) => e.text.includes(`舰队 #${reserve.id} 加入防守方`))).toBe(true);
    expect(rep.sides[1].fleetIds).toContain(reserve.id);
  });

  it('sends reserves when a listening post sees an incoming attack before battle', async () => {
    const defender = await baronCorp(game);
    const attacker = await player();
    const ownerId = defender.leader;
    const garrison = ok(await M().fleets.recruit(ownerId, { typeKey: 'shuttle_spear', count: 3 }));
    const reserve = ok(await M().fleets.recruit(ownerId, { typeKey: 'shuttle_spear', count: 3 }));
    const low = nearestLow(garrison.systemId);
    ok(await M().defense.save(ownerId, { systemId: low, garrisonFleetIds: [garrison.id], reinforceFleetIds: [reserve.id], retreat: 'holdOut', protectFleetIds: [] }));
    await advance(async () => (await fleetOf(ownerId, garrison.id)).status === 'garrison');
    const enemy = ok(await M().fleets.recruit(attacker.id, { typeKey: 'shuttle_spear', count: 2 }));
    const planet = Object.values(map.planets).find((entry) => entry.systemId === enemy.systemId)!;
    const post = await db.tx(async (q) => {
      const row = await insertRow(q, { typeKey: 'listeningPost', corpId: defender.corpId, systemId: enemy.systemId,
        planetId: planet.id, moonIndex: null, slot: 7, deployEndsAt: clock,
        hp: pack.structureTypes.listeningPost.hp, settings: defaultSettings('预警观察站'),
        miningOre: null, deployedBy: ownerId, at: clock });
      await updateRow(q, row.id, { state: 'online', deploy_ends_at: null, fuel: 100 }, clock);
      return row.id;
    });
    await structuresOf(game).refresh(post);
    ok(await S().setOrders(attacker.id, { fleetIds: [enemy.id], order: { kind: 'attack', targetFleetId: garrison.id } }));
    await advance(async () => (await fleetOf(ownerId, reserve.id)).orders[0]?.kind === 'garrison', 3);
    expect((await fleetOf(ownerId, reserve.id)).orders[0]).toMatchObject({ kind: 'garrison', systemId: low });
    expect(B().battleIn(low)).toBeUndefined();
  });
});
