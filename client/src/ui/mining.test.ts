import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { EntitySnapshot, ModuleState, ShipStatePayload } from '@xj/shared/protocol/messages';
import { holdCapLookup, withResourceHoldNodes, type ContainerNode } from './inventory/ContainerTree';
import {
  applyAsteroidUpdates,
  asteroidFade,
  asteroidMenu,
  harvestHoldBar,
  mineCheck,
  miningErrorText,
  ORE_BAR_COLOR,
  ORE_BAR_WARN_COLOR,
} from './mining';
import { overviewRows, type OverviewInput } from './overviewRows';

const pack = loadConfigPack();

function snap(id: number, kind: EntitySnapshot['kind'], x: number, extra: Partial<EntitySnapshot> = {}): EntitySnapshot {
  return {
    id,
    kind,
    name: `对象${id}`,
    typeKey: 't',
    radius: 50,
    visual: 'v',
    owner: null,
    standing: 'neutral',
    motion: { id, pos: { x, y: 0, z: 0 }, vel: { x: 0, y: 0, z: 0 }, cmd: { kind: 'stop' }, state: 'idle', speedFrac: 0, maxSpeed: 0, tau: 1 },
    ...extra,
  } as EntitySnapshot;
}

const asteroid = (id: number, x: number, remaining = 5_000, radius = 500) =>
  snap(id, 'asteroid', x, { name: '灰岩小行星', typeKey: 'ore_greyrock', ore: 'ore_greyrock', remaining, radius, visual: '小行星_圆' });

const input = (s: EntitySnapshot): OverviewInput => ({ snap: s, pos: s.motion.pos, vel: { x: 0, y: 0, z: 0 }, typeName: 't', icon: null });

const miner = (slot: number, active = false): ModuleState => ({ key: 'miner_std', slot, active, stopping: false, cycleStart: 0, cycleTime: 60, targetId: null });

function shipState(p: Partial<ShipStatePayload> = {}): Pick<ShipStatePayload, 'modules' | 'locks' | 'holds'> {
  return {
    modules: [miner(0), miner(1)],
    locks: [],
    holds: { cargo: { used: 0, cap: 150 }, ore: { used: 0, cap: 5_000 } },
    ...p,
  };
}

describe('client mining (M2 task 10)', () => {
  it('overview mining tab lists asteroids with ore and reserve', () => {
    const items = [input(snap(1, 'ship', 0)), input(snap(2, 'ship', 3_000)), input(asteroid(10, 20_000, 7_200)), input(asteroid(11, 9_000, 1_500)), input(snap(20, 'celestial', 50_000))];
    const mining = overviewRows(items, 1, { x: 0, y: 0, z: 0 }, 'mining');
    expect(mining.map((r) => r.id)).toEqual([11, 10]);
    expect(mining[0]).toMatchObject({ name: '灰岩小行星', ore: 'ore_greyrock', remaining: 1_500, distance: 8_500 });
    expect(mining[1]).toMatchObject({ remaining: 7_200, distance: 19_500 });
    // 综合页签不显示小行星，战斗页签只列舰船
    expect(overviewRows(items, 1, { x: 0, y: 0, z: 0 }, 'general').map((r) => r.id)).toEqual([2, 20]);
    expect(overviewRows(items, 1, { x: 0, y: 0, z: 0 }, 'combat').map((r) => r.id)).toEqual([2]);
  });

  it('asteroid context menu offers lock and mine', () => {
    const a = asteroid(10, 5_000);
    // 未锁定：可以锁定，开采灰色并说明原因
    const before = asteroidMenu(a, shipState(), pack);
    expect(before.map((x) => x.label)).toEqual(['接近', '环绕 ▸', '锁定', '开采', '查看信息']);
    expect(before.find((x) => x.action === 'lock')!.disabled).toBeNull();
    expect(before.find((x) => x.action === 'mine')!.disabled).toBe('需要先锁定这颗小行星');
    expect(before.find((x) => x.action === 'orbit')!.sub).toContain(5_000);
    // 已锁定、两个采矿器一个在工作：开采只激活空闲的那个；锁定项变成解锁
    const st = shipState({ modules: [miner(0, true), miner(1)], locks: [{ targetId: 10, progress: 1, doneAt: 0 }] });
    const after = asteroidMenu(a, st, pack);
    expect(after.map((x) => x.label)).toEqual(['接近', '环绕 ▸', '解锁', '开采', '查看信息']);
    const mine = after.find((x) => x.action === 'mine')!;
    expect(mine.disabled).toBeNull();
    expect(mine.slots).toEqual([1]);
  });

  it('hud shows ore hold usage and warning color', () => {
    expect(harvestHoldBar({ cargo: { used: 0, cap: 150 }, ore: null }, 'ore')).toBeNull();
    const half = harvestHoldBar({ cargo: { used: 0, cap: 150 }, ore: { used: 2_500, cap: 5_000 } }, 'ore')!;
    expect(half).toMatchObject({ frac: 0.5, warn: false, color: ORE_BAR_COLOR, text: '矿舱 2,500 / 5,000 m³' });
    const nearFull = harvestHoldBar({ cargo: { used: 0, cap: 150 }, ore: { used: 4_500, cap: 5_000 } }, 'ore')!;
    expect(nearFull).toMatchObject({ frac: 0.9, warn: true, color: ORE_BAR_WARN_COLOR });
  });

  it('ice and gas menus select only their own harvesters and check the matching hold', () => {
    const ice = { id: 11, typeKey: 'ice_blue' };
    const gas = { id: 12, typeKey: 'gas_amber_mist' };
    const st = shipState({
      modules: [miner(0), { ...miner(1), key: 'ice_harvester' }, { ...miner(2), key: 'gas_harvester' }],
      locks: [ice, gas].map(({ id }) => ({ targetId: id, progress: 1, doneAt: 0 })),
      holds: { cargo: { used: 150, cap: 150 }, ore: null, ice: { used: 0, cap: 20_000 }, gas: { used: 7_999, cap: 8_000 } },
    });
    const mine = (target: typeof ice) => asteroidMenu(target, st, pack).find((entry) => entry.action === 'mine');
    expect(mine(ice)).toMatchObject({ label: '采冰', disabled: null, slots: [1] });
    expect(mine(gas)).toMatchObject({ label: '采气', disabled: '气舱已满', slots: [] });
    expect(harvestHoldBar(st.holds, 'gas')).toMatchObject({ warn: true, text: '气舱 7,999 / 8,000 m³' });
    expect(miningErrorText('CARGO_FULL', { reason: 'iceHold' })).toBe('冰舱已满，无法开采');
    expect(miningErrorText('INVALID_INPUT', { reason: 'gasOnly' })).toBe('气舱只能存放气体');

    st.holds.gas = null;
    expect(mine(gas)?.disabled).toBe('货舱已满');
    st.holds.cargo.used = 0;
    expect(mine(gas)).toMatchObject({ disabled: null, slots: [2] });
    st.modules = [miner(0)];
    expect(mine(ice)).toMatchObject({ disabled: '没有装配适用的采冰器', slots: [] });
  });

  it('deep mining obeys the resource grade and trained skill', () => {
    const rare = { id: 12, typeKey: 'ore_amethyst_pure' };
    const common = { id: 13, typeKey: 'ore_greyrock_enriched' };
    const st = shipState({
      modules: [miner(0), { ...miner(1), key: 'deep_miner' }],
      locks: [rare, common].map(({ id }) => ({ targetId: id, progress: 1, doneAt: 0 })),
    });
    expect(mineCheck(st, rare, pack, {}).disabled).toBe('需要深层采矿 1 级');
    expect(mineCheck(st, rare, pack, { deep_mining: 3 })).toEqual({ slots: [0, 1], disabled: null });
    expect(mineCheck(st, common, pack, { deep_mining: 3 })).toEqual({ slots: [0], disabled: null });
  });

  it('asteroid update changes reserve only and fade runs to completion', () => {
    const entities = new Map<number, { snap: EntitySnapshot }>([
      [10, { snap: asteroid(10, 0, 5_000) }],
      [1, { snap: snap(1, 'ship', 0) }],
    ]);
    const before = entities.get(10)!.snap;
    expect(applyAsteroidUpdates(entities, { updates: [{ id: 10, remaining: 4_976 }, { id: 1, remaining: 3 }, { id: 99, remaining: 0 }] })).toEqual([10]);
    expect(entities.get(10)!.snap).toBe(before);
    expect(before.remaining).toBe(4_976);
    expect(asteroidFade(0)).toMatchObject({ opacity: 1, done: false });
    expect(asteroidFade(10).done).toBe(true);
  });

  it('container tree shows the specialized holds of docked and undocked ships', () => {
    const nodes: ContainerNode[] = [
      { loc: { kind: 'cargo', shipId: 7 }, label: '掘蚁 · 货舱', depth: 0 },
      { loc: { kind: 'hangar', stationId: 1 }, label: '本站机库', depth: 0 },
      { loc: { kind: 'cargo', shipId: 8 }, label: '启程 · 货舱', depth: 1 },
      { loc: { kind: 'cargo', shipId: 9 }, label: '凿冰 · 货舱', depth: 1 },
      { loc: { kind: 'cargo', shipId: 10 }, label: '拾雾 · 货舱', depth: 1 },
    ];
    const ships = [{ id: 7, typeKey: 'mining_ant' }, { id: 8, typeKey: 'qicheng' }, { id: 9, typeKey: 'zaobing' }, { id: 10, typeKey: 'shiwu' }];
    const out = withResourceHoldNodes(nodes, holdCapLookup(pack, ships, null));
    expect(out.map((n) => n.label)).toEqual(['掘蚁 · 货舱', '矿舱', '本站机库', '启程 · 货舱', '凿冰 · 货舱', '冰舱', '拾雾 · 货舱', '气舱']);
    expect(out[1]).toMatchObject({ loc: { kind: 'oreHold', shipId: 7 }, depth: 1 });
    expect(out[5]).toMatchObject({ loc: { kind: 'iceHold', shipId: 9 }, depth: 2 });
    expect(out[7]).toMatchObject({ loc: { kind: 'gasHold', shipId: 10 }, depth: 2 });
    const inSpace = holdCapLookup(pack, [], { shipId: 7, holds: { ore: { cap: 5_000 }, ice: { cap: 20_000 }, gas: { cap: 0 } } });
    expect(withResourceHoldNodes([nodes[0]], inSpace).map((n) => n.loc?.kind)).toEqual(['cargo', 'oreHold', 'iceHold']);
  });
});
