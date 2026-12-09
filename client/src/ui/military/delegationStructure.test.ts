import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import { keepAll, structureGrantors, structureRulesPayload, visibleTurrets } from './delegationStructureLogic';

const pack = loadConfigPack();

describe('托管授权：建筑操作', () => {
  it('payload only carries rules that change', () => {
    expect(structureRulesPayload(12, keepAll())).toBeNull();
    expect(structureRulesPayload(12, { ...keepAll(), hostileNpc: 'off', aggressors: 'on' })).toEqual({ structureId: 12, turretRules: { aggressors: true, hostileNpc: false } });
  });

  it('lists grantors with structure permission and visible turrets', () => {
    expect(
      structureGrantors([
        { grantorId: 1, grantorName: '甲', permissions: ['vision', 'structure'] },
        { grantorId: 2, grantorName: '乙', permissions: ['vision'] },
      ]),
    ).toEqual([{ id: 1, name: '甲' }]);
    const snaps = [
      { name: '北门炮台', typeKey: 'heavyTurret', structure: { structureId: 9, typeKey: 'heavyTurret', state: 'online' as const, ownerCorpId: 1, ownerTicker: 'ABC', timerEndsAt: null } },
      { name: '舰船', typeKey: 'x' },
    ];
    expect(visibleTurrets(snaps, pack)).toEqual([{ structureId: 9, name: '北门炮台', ticker: 'ABC' }]);
  });
});
