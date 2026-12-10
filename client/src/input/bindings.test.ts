import { afterEach, describe, expect, it } from 'vitest';
import { COMBOS } from '../dev/KeyTest';
import { assignBinding, checkCapture } from '../ui/settings/keybindEdit';
import { windowForCombo } from '../state/store';
import { bindingLabel, moduleActionSlot, moduleKeyLabel, resolveKeyAction, useKeybinds } from './bindings';

const key = (code: string, mods: { alt?: boolean; shift?: boolean; ctrl?: boolean } = {}) => ({ code, altKey: !!mods.alt, shiftKey: !!mods.shift, ctrlKey: !!mods.ctrl });
const captain = { mapOpen: false, view: 'captain' as const };

afterEach(() => useKeybinds.getState().setOverrides({}));

describe('client keybinds', () => {
  it('defaults: Alt+Y opens assets, F9 / Shift+F9 drive module slot 7, Alt+A does nothing', () => {
    expect(resolveKeyAction(key('KeyY', { alt: true }), captain)).toBe('window.assets');
    expect(windowForCombo('Alt+Y')).toBe('assets');
    expect(resolveKeyAction(key('KeyA', { alt: true }), captain)).toBeNull();
    const f9 = resolveKeyAction(key('F9'), captain)!;
    expect(f9).toBe('module.weapon7');
    expect(moduleActionSlot(f9)).toEqual({ row: 'weapon', index: 6 });
    expect(moduleActionSlot(resolveKeyAction(key('F9', { shift: true }), captain)!)).toEqual({ row: 'active', index: 6 });
    expect(resolveKeyAction(key('F7'), captain)).toBeNull();
    expect(moduleKeyLabel('weapon', 7)).toBe('F9');
    expect(resolveKeyAction(key('KeyQ'), captain)).toBe('flight.approach');
    // 地图打开时飞行键交给地图，Alt 窗口键照常
    expect(resolveKeyAction(key('KeyQ'), { mapOpen: true, view: 'captain' })).toBeNull();
    expect(resolveKeyAction(key('KeyR', { alt: true }), { mapOpen: true, view: 'captain' })).toBe('window.market');
  });

  it('a saved override takes effect immediately and conflicts unbind the other action', () => {
    useKeybinds.getState().setOverrides({ 'window.assets': 'Alt+A' });
    expect(resolveKeyAction(key('KeyA', { alt: true }), captain)).toBe('window.assets');
    expect(resolveKeyAction(key('KeyY', { alt: true }), captain)).toBeNull();
    expect(bindingLabel('window.assets')).toBe('Alt + A');

    const b = useKeybinds.getState().bindings;
    expect(checkCapture(b, 'window.market', 'Alt+F')).toMatchObject({ kind: 'reserved' });
    expect(checkCapture(b, 'window.market', 'Alt+A')).toEqual({ kind: 'conflict', combo: 'Alt+A', others: ['window.assets'] });
    const next = assignBinding(b, 'window.market', 'Alt+A');
    expect(next).toEqual({ 'window.assets': null, 'window.market': 'Alt+A' });
    useKeybinds.getState().setOverrides(next);
    expect(resolveKeyAction(key('KeyA', { alt: true }), captain)).toBe('window.market');
    expect(bindingLabel('window.assets')).toBe('—');
  });

  it('key test page lists the new defaults', () => {
    expect(COMBOS).toEqual(expect.arrayContaining(['Alt+Y', 'F9', 'Shift+F9', 'Alt+R', 'F7']));
  });
});
