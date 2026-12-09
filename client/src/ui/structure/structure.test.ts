import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import { playerStationIdOf, structureEntityIdOf, structureIdOfStation } from '@xj/shared/formulas/structure';
import type { EntitySnapshot } from '@xj/shared/protocol/messages';
import type { StructureSettings, StructureSlotsView, StructureView } from '@xj/shared/structure/types';
import { overviewRows, type OverviewInput } from '../overviewRows';
import {
  applyStructureUpdate,
  blockedText,
  draftOf,
  fuelInfo,
  isPlayerStationId,
  kitDeployDisabled,
  lowPowerText,
  playerStationButtons,
  playerStationInfo,
  playerStationServices,
  seenOf,
  settingsPatch,
  slotOptions,
  structureErrorText,
  structureIdOfEntity,
  structureMenu,
  structureTimer,
  structureTypeLabel,
} from './structureLogic';

const pack = loadConfigPack();
const HOUR = 3_600_000;

const settings = (over: Partial<StructureSettings> = {}): StructureSettings => ({
  name: '前哨一号',
  dockAccess: 'corp',
  officeRent: 0,
  engineeringFee: 0,
  refineryFee: 0,
  turretRules: { aggressors: true, hostileTagged: true, hostileNpc: true },
  ...over,
});

function view(over: Partial<StructureView> = {}): StructureView {
  return {
    id: 7,
    typeKey: 'stationMedium',
    name: '前哨一号',
    ownerCorpId: 3,
    ownerName: '测试军团',
    systemId: 1,
    planetId: 1,
    moonIndex: null,
    slot: 0,
    state: 'online',
    underAttack: false,
    deployEndsAt: null,
    unanchorEndsAt: null,
    fuel: { rods: 100, perHour: 25, hoursLeft: 4, emptySince: null },
    hp: { shield: 1, armor: 1, structure: 1 },
    hpMax: { shield: 1, armor: 1, structure: 1 },
    settings: settings(),
    stationId: playerStationIdOf(7),
    entityId: structureEntityIdOf(7),
    can: { manage: true, fuel: true },
    ...over,
  };
}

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

const structSnap = (structureId: number, typeKey: string, state: 'online' | 'deploying' | 'lowPower' | 'unanchoring' = 'online', x = 10_000) =>
  snap(structureEntityIdOf(structureId), 'structure', x, {
    typeKey,
    radius: 1_000,
    name: '建筑',
    structure: { structureId, typeKey, state, ownerCorpId: 3, ownerTicker: 'TST', timerEndsAt: null },
  });

describe('M5 任务 17：客户端建筑', () => {
  it('ids: entity and player station ids map back to structure id', () => {
    expect(structureIdOfEntity(structureEntityIdOf(12))).toBe(12);
    expect(structureIdOfEntity(5)).toBeNull();
    expect(isPlayerStationId(playerStationIdOf(3))).toBe(true);
    expect(isPlayerStationId(60_000_001)).toBe(false);
    expect(structureIdOfStation(playerStationIdOf(3))).toBe(3);
  });

  it('kit deploy menu: needs cargo of current ship in space', () => {
    const kit = { typeKey: 'kit_station_small', location: { kind: 'cargo' as const, shipId: 5 } };
    expect(kitDeployDisabled(kit, pack, { docked: false, shipId: 5 })).toBeNull();
    expect(kitDeployDisabled(kit, pack, { docked: true, shipId: 5 })).toContain('太空');
    expect(kitDeployDisabled({ ...kit, location: { kind: 'hangar', stationId: 1 } }, pack, { docked: false, shipId: 5 })).toContain('货舱');
    expect(kitDeployDisabled(kit, pack, { docked: false, shipId: 6 })).toContain('当前座舰');
  });

  it('slot options: blocked reason in Chinese, occupied and placement greyed', () => {
    const planet = { name: '甲星 I', moons: [{ name: '甲星 I-a', pos: { x: 0, y: 0, z: 0 }, radius: 100 }] };
    const v: StructureSlotsView = {
      planetId: 1,
      blocked: null,
      slots: [
        { moonIndex: null, slot: 0, structureId: 9, typeKey: 'heavyTurret' },
        { moonIndex: null, slot: 1, structureId: null, typeKey: null },
        { moonIndex: 0, slot: 0, structureId: null, typeKey: null },
      ],
    };
    const opts = slotOptions(v, planet, pack.structureTypes.stationMedium, pack);
    expect(opts.map((o) => o.label)).toEqual(['星球设施位 1', '星球设施位 2', '甲星 I-a 设施位']);
    expect(opts[0].disabled).toContain(pack.names.heavyTurret);
    expect(opts[1].disabled).toBeNull();
    // 中型空间站只能建在星球设施位
    expect(opts[2].disabled).toContain('卫星');
    const blocked = slotOptions({ ...v, blocked: 'notOwnFief' }, planet, pack.structureTypes.stationSmall, pack);
    expect(blocked.every((o) => o.disabled === blockedText('notOwnFief'))).toBe(true);
    expect(blockedText('highSec')).toBe('高安星系不能部署建筑');
  });

  it('fuel countdown from hoursLeft and low power hint', () => {
    const v = view();
    expect(fuelInfo(v, 0, 0).hoursLeft).toBe(4);
    expect(fuelInfo(v, 0, HOUR).hoursLeft).toBeCloseTo(3);
    expect(fuelInfo(v, 0, HOUR).warn).toBe(true);
    // 部署中不烧燃料，不倒计时
    expect(fuelInfo(view({ state: 'deploying' }), 0, HOUR).hoursLeft).toBe(4);
    const low = view({ state: 'lowPower', fuel: { rods: 0, perHour: 25, hoursLeft: 0, emptySince: 0 } });
    expect(lowPowerText(low, pack, 24 * HOUR)).toContain('还剩 6 天');
    expect(lowPowerText(v, pack, 0)).toBeNull();
  });

  it('deploy timer progress', () => {
    const t = pack.structureTypes.stationSmall;
    const now = 1_000_000;
    const tm = structureTimer(view({ typeKey: 'stationSmall', state: 'deploying', deployEndsAt: now + (t.deployTimeS * 1000) / 2 }), pack, now);
    expect(tm?.label).toBe('部署中');
    expect(tm?.frac).toBeCloseTo(0.5);
    expect(structureTimer(view(), pack, now)).toBeNull();
  });

  it('settings patch only changed fields with fee bounds', () => {
    const cur = settings();
    const d = { ...draftOf(cur), dockAccess: 'faction' as const, engineeringFeePct: '5' };
    const r = settingsPatch(cur, d, pack);
    expect(r.error).toBeNull();
    expect(r.patch).toEqual({ dockAccess: 'faction', engineeringFee: 0.05 });
    expect(settingsPatch(cur, { ...draftOf(cur), refineryFeePct: '9' }, pack).error).toContain('精炼厂');
    expect(settingsPatch(cur, draftOf(cur), pack).patch).toEqual({});
    // 市场附加税费（旧设置没有字段时按 0）
    expect(settingsPatch(cur, { ...draftOf(cur), marketTaxPct: '3', brokerFeePct: '1.5' }, pack).patch).toEqual({ marketTax: 0.03, brokerFee: 0.015 });
  });

  it('structure update merge and removal', () => {
    let c = applyStructureUpdate({ views: {}, receivedAt: {} }, { structures: [view()] }, 5);
    expect(c.views[7].name).toBe('前哨一号');
    expect(c.receivedAt[7]).toBe(5);
    c = applyStructureUpdate(c, { removed: [7] }, 6);
    expect(c.views[7]).toBeUndefined();
  });

  it('overview lists structures with surface distance; turrets in combat tab', () => {
    const items: OverviewInput[] = [structSnap(1, 'stationSmall'), structSnap(2, 'heavyTurret', 'online', 20_000), snap(3, 'ship', 5_000)].map((s) => ({
      snap: s,
      pos: s.motion.pos,
      vel: s.motion.vel,
      typeName: '',
      icon: null,
    }));
    const general = overviewRows(items, null, { x: 0, y: 0, z: 0 }, 'general');
    expect(general.find((r) => r.kind === 'structure')?.distance).toBe(9_000);
    const combat = overviewRows(items, null, { x: 0, y: 0, z: 0 }, 'combat');
    expect(combat.map((r) => r.id)).toEqual([3, structureEntityIdOf(2)]);
    expect(structureTypeLabel(structSnap(1, 'stationSmall', 'deploying'), pack)).toBe(`${pack.names.stationSmall}（部署中）`);
  });

  it('structure context menu: dock for stations, manage for own, lock for others', () => {
    const own = structureMenu(structSnap(1, 'stationMedium'), { mine: true, locked: false, inSpace: true }, pack);
    expect(own.map((e) => e.label)).toEqual(['接近', '环绕 ▸', '对准', '跃迁至 ▸', '停靠', '管理', '查看信息']);
    const other = structureMenu(structSnap(2, 'heavyTurret'), { mine: false, locked: false, inSpace: true }, pack);
    expect(other.map((e) => e.label)).toEqual(['接近', '环绕 ▸', '对准', '跃迁至 ▸', '锁定', '查看信息']);
    const deploying = structureMenu(structSnap(1, 'stationSmall', 'deploying'), { mine: false, locked: false, inSpace: true }, pack);
    expect(deploying.find((e) => e.action === 'dock')?.disabled).toContain('部署中');
  });

  it('dock access error in Chinese', () => {
    expect(structureErrorText('ILLEGAL_TARGET', { reason: 'dockAccess' })).toBe('没有这座空间站的停靠权限');
    expect(structureErrorText('NO_PERMISSION', { reason: 'notOwnFief' })).toContain('封地');
    expect(structureErrorText('OUT_OF_RANGE', { distance: 80_000, required: 50_000 })).toContain('50 km');
  });

  it('player station view: name from own list or seen snapshot, services by functions', () => {
    const sid = playerStationIdOf(7);
    const seen = seenOf(structSnap(7, 'stationSmall'), 1)!;
    const a = playerStationInfo(sid, { seen }, pack)!;
    expect(a.name).toBe('建筑');
    expect(a.owner).toContain('TST');
    const b = playerStationInfo(sid, { mine: view(), seen }, pack)!;
    expect(b.name).toBe('前哨一号');
    const unknown = playerStationInfo(sid, {}, pack)!;
    expect(unknown.name).toBe('玩家空间站 #7');
    expect(playerStationInfo(60_000_001, {}, pack)).toBeNull();

    const small = playerStationButtons(pack.structureTypes.stationSmall.functions, 'online');
    const on = (bs: typeof small) => bs.filter((x) => x.enabled).map((x) => x.key);
    expect(on(small)).toEqual(['fitting', 'repair', 'clone']);
    expect(on(playerStationButtons(pack.structureTypes.stationMedium.functions, 'online'))).toEqual(['fitting', 'repair', 'market', 'industry', 'clone']);
    expect(on(playerStationButtons(pack.structureTypes.stationMedium.functions, 'lowPower'))).toEqual([]);
    expect(on(playerStationButtons(null, null))).toEqual(['fitting', 'repair', 'market', 'industry', 'clone']);
    expect(playerStationServices(pack.structureTypes.stationMedium.functions, true)).toEqual(['fitting', 'repair', 'clone', 'market', 'industry']);
  });
});
