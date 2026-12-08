import { describe, expect, it, vi } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import { emptySlots, fittingStats, M0_SKILL_LEVEL, validateFitting } from '@xj/shared/formulas/fitting';
import type { ShipType } from '@xj/shared/config/types';
import { dropModuleOnSlot, fitToFirstSlot, removeFromSlot, slotReasons, statsOf, type FitContext } from './fittingLogic';

const pack = loadConfigPack();

describe('fitting window', () => {
  it('sim mode stats equal shared fittingStats', async () => {
    const send = vi.fn(async (_type: unknown, _payload?: unknown) => ({ ok: true }));
    const ship = pack.ships.long_ji;
    let ctx: FitContext = { mode: 'sim', ship, slots: emptySlots(ship), shipId: null, readOnly: '太空中只能查看' };
    // 模拟模式：拖到指定槽位、双击装到第一个可用槽，都只改本地
    const steps: [string, 'drop' | 'dbl'][] = [
      ['rapid_gun_m', 'drop'],
      ['missile_standard', 'dbl'],
      ['afterburner_m', 'dbl'],
      ['armor_plate_m', 'dbl'],
      ['shield_extender_m', 'dbl'],
    ];
    for (const [key, how] of steps) {
      const r = how === 'drop' ? await dropModuleOnSlot(ctx, key, null, { kind: 'weapon', index: 2 }, pack, send) : await fitToFirstSlot(ctx, key, null, pack, send);
      expect(r.ok).toBe(true);
      if (r.ok) ctx = { ...ctx, slots: r.slots };
    }
    expect(ctx.slots.weapon).toEqual(['missile_standard', null, 'rapid_gun_m', null]);
    expect(ctx.slots.active[0]).toBe('afterburner_m');
    expect(statsOf(ship, ctx.slots, pack)).toEqual(fittingStats(ship, ctx.slots, pack, M0_SKILL_LEVEL));
    // 模拟模式可以换舰船：护卫舰装 S 型
    const frig = pack.ships.shuttle_spear;
    const r = await fitToFirstSlot({ ...ctx, ship: frig, slots: emptySlots(frig) }, 'rapid_gun_s', null, pack, send);
    expect(r.ok && statsOf(frig, r.slots, pack)).toEqual(r.ok && fittingStats(frig, r.slots, pack, M0_SKILL_LEVEL));
    // 卸下也只改本地
    const off = await removeFromSlot(ctx, { kind: 'weapon', index: 2 }, send);
    expect(off.ok && off.slots.weapon[2]).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('over-CPU slot shows reason and sends no request', async () => {
    const send = vi.fn(async (_type: unknown, _payload?: unknown) => ({ ok: true }));
    const base = pack.ships.shuttle_spear;
    // CPU 只有 25 的测试舰：已装一个 20 CPU 的轻型导弹发射器
    const ship: ShipType = { ...base, attributes: { ...base.attributes, cpu: 25 } };
    const slots = { ...emptySlots(ship), weapon: ['missile_light', null, null] };
    expect(validateFitting(ship, slots, pack).ok).toBe(true);
    const ctx: FitContext = { mode: 'real', ship, slots, shipId: 9, readOnly: null };

    // 拖动时：超出 CPU 的槽位标红并给出原因，尺寸、槽位类型不对的也一样
    const reasons = slotReasons(ship, slots, 'missile_light', pack);
    expect(reasons.get('weapon:1')).toMatch(/CPU 不足.*40.*25/);
    expect(reasons.get('weapon:0')).toContain('先卸下');
    expect(reasons.get('active:0')).toContain('不能装进主动槽');
    expect(slotReasons(ship, slots, 'rapid_gun_m', pack).get('weapon:1')).toContain('尺寸不符');

    // 放下：不发请求，返回原因
    const r = await dropModuleOnSlot(ctx, 'missile_light', 101, { kind: 'weapon', index: 1 }, pack, send);
    expect(r).toEqual({ ok: false, reason: expect.stringContaining('CPU 不足') });
    expect(send).not.toHaveBeenCalled();

    // 合法的放下才发 FitModule
    const ok = await dropModuleOnSlot(ctx, 'afterburner_s', 102, { kind: 'active', index: 0 }, pack, send);
    expect(ok.ok).toBe(false); // 15 + 20 = 35 > 25，同样被挡
    expect(send).not.toHaveBeenCalled();
    const roomy: FitContext = { ...ctx, ship: base };
    expect((await dropModuleOnSlot(roomy, 'missile_light', 101, { kind: 'weapon', index: 1 }, pack, send)).ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toEqual({ shipId: 9, itemId: 101, slot: { kind: 'weapon', index: 1 } });

    // 太空中只读：不发请求
    send.mockClear();
    const ro = await dropModuleOnSlot({ ...roomy, readOnly: '太空中只能查看，不能装卸' }, 'missile_light', 101, { kind: 'weapon', index: 1 }, pack, send);
    expect(ro).toEqual({ ok: false, reason: '太空中只能查看，不能装卸' });
    expect(send).not.toHaveBeenCalled();
  });
});
