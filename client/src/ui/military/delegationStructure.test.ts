import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import { delegatedTurrets, keepAll, structureGrantors, structureRulesPayload } from './delegationStructureLogic';

const pack = loadConfigPack();

describe('托管授权：建筑操作', () => {
  it('payload only carries rules that change', () => {
    expect(structureRulesPayload(12, keepAll())).toBeNull();
    expect(structureRulesPayload(12, { ...keepAll(), hostileNpc: 'off', aggressors: 'on' })).toEqual({ structureId: 12, turretRules: { aggressors: true, hostileNpc: false } });
  });

  it('lists grantors with structure permission and their turrets across systems', () => {
    expect(
      structureGrantors([
        { grantorId: 1, grantorName: '甲', permissions: ['vision', 'structure'] },
        { grantorId: 2, grantorName: '乙', permissions: ['vision'] },
      ]),
    ).toEqual([{ id: 1, name: '甲' }]);
    const structures = [
      { id: 9, name: '北门炮台', typeKey: 'heavyTurret', systemId: 3, ticker: 'ABC' },
      { id: 12, name: '南门炮台', typeKey: 'heavyTurret', systemId: 21, ticker: 'ABC' },
      { id: 13, name: '采矿站', typeKey: 'smallStation', systemId: 3, ticker: 'ABC' },
    ];
    expect(delegatedTurrets({ structures }, pack)).toEqual(structures.slice(0, 2));
  });
});
