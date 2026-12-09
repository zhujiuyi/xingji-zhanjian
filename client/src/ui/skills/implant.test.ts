import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { ItemView } from '@xj/shared/asset/types';
import { implantEffectText, implantInstallDisabled, ledgerText, mergeLedger, nextBeforeId, slotName, trainingBonusPct } from './implantState';

const pack = loadConfigPack();
const item = { typeKey: 'implant_mingshi_basic', location: { kind: 'hangar', stationId: 7 } } as Pick<ItemView, 'typeKey' | 'location'>;

describe('植入体与训练点流水', () => {
  it('implant can be installed when docked with enough neural adaptation', () => {
    expect(implantInstallDisabled(pack, item, { dockedStationId: 7, neuralLevel: 1 })).toBeNull();
    expect(slotName(1)).toBe('学识');
    expect(implantEffectText(pack.items.implant_mingshi_basic.implant!)).toBe('训练速度 +3%');
    expect(trainingBonusPct(1030, 1000)).toBe(3);
  });

  it('ledger pages merge newest first and give the next beforeId', () => {
    const e = (id: number) => ({ id, account: 'reserve' as const, delta: 100, balanceAfter: id * 100, source: 'mission' as const, countsCap: true, at: id });
    const first = mergeLedger([], { entries: [e(5), e(4)], more: true });
    const all = mergeLedger(first, { entries: [e(3), e(2)], more: false });
    expect(all.map((x) => x.id)).toEqual([5, 4, 3, 2]);
    expect(nextBeforeId(first, true)).toBe(4);
    expect(nextBeforeId(all, false)).toBeNull();
    expect(ledgerText(pack, e(1))).toBe('势力任务 · 储备池 · 计入周上限');
  });
});
