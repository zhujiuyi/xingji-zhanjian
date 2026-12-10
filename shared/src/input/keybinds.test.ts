import { describe, expect, it } from 'vitest';
import {
  comboFromEvent,
  diffFromDefaults,
  effectiveKeybinds,
  findConflicts,
  fixedConflict,
  isReservedCombo,
  KEYBIND_ACTIONS,
  keybindAction,
  normalizeCombo,
  validateOverrides,
} from './keybinds';

describe('keybind table', () => {
  it('defaults: assets Alt+Y, weapon slot 7 F9 / Shift+F9, market Alt+R, no default uses a reserved key or conflicts', () => {
    expect(keybindAction('window.assets')?.def).toBe('Alt+Y');
    expect(keybindAction('window.market')?.def).toBe('Alt+R');
    expect(keybindAction('module.weapon7')?.def).toBe('F9');
    expect(keybindAction('module.active7')?.def).toBe('Shift+F9');
    expect(keybindAction('module.weapon8')?.def).toBe('F8');
    expect(keybindAction('global.commandView')?.def).toBe('Tab');
    const defaults = effectiveKeybinds();
    for (const a of KEYBIND_ACTIONS) {
      if (!a.def) continue;
      expect(normalizeCombo(a.def), a.id).toBe(a.def);
      expect(isReservedCombo(a.def), a.id).toBe(false);
      expect(findConflicts(defaults, a.id, a.def), a.id).toEqual([]);
      expect(fixedConflict(a.id, a.def), a.id).toBeNull();
    }
    expect(new Set(KEYBIND_ACTIONS.map((a) => a.id)).size).toBe(KEYBIND_ACTIONS.length);
  });

  it('reserved keys from 9.6 are recognised', () => {
    for (const c of ['Ctrl+W', 'Ctrl+T', 'Ctrl+N', 'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Ctrl+R', 'Ctrl+F5', 'F7', 'F11', 'F12', 'Alt+D', 'Alt+E', 'Alt+F', 'Alt+F4', 'Alt+Tab', 'Alt+Space', 'Ctrl+1', 'Ctrl+0']) {
      expect(isReservedCombo(c), c).toBe(true);
    }
    expect(isReservedCombo('alt+d')).toBe(true);
    expect(isReservedCombo('Alt+A')).toBe(false);
    expect(isReservedCombo('F9')).toBe(false);
  });

  it('combo parsing and event mapping', () => {
    expect(normalizeCombo('shift+alt+y')).toBe('Alt+Shift+Y');
    expect(normalizeCombo('f9')).toBe('F9');
    expect(normalizeCombo('Shift+=')).toBe('Shift+=');
    expect(comboFromEvent({ code: 'KeyY', altKey: true, ctrlKey: false, shiftKey: false })).toBe('Alt+Y');
    expect(comboFromEvent({ code: 'F9', altKey: false, ctrlKey: false, shiftKey: true })).toBe('Shift+F9');
    expect(comboFromEvent({ code: 'Equal', altKey: false, ctrlKey: false, shiftKey: false })).toBe('=');
    expect(comboFromEvent({ code: 'ShiftLeft', altKey: false, ctrlKey: false, shiftKey: true })).toBeNull();
  });

  it('conflicts within the same or always-on context; captain and map keys do not clash', () => {
    const b = effectiveKeybinds();
    expect(findConflicts(b, 'window.assets', 'Alt+R')).toEqual(['window.market']);
    expect(findConflicts(b, 'drone.attack', 'X')).toEqual(['flight.stop']);
    // 窗口键全局生效，与舰长视角的键冲突
    expect(findConflicts(b, 'window.assets', 'Q')).toEqual(['flight.approach']);
    // 舰长视角和地图互不冲突（地图打开时飞行键交给地图）
    expect(findConflicts(b, 'map.close', 'X')).toEqual([]);
    expect(fixedConflict('command.recenter', '3')).not.toBeNull();
  });

  it('overrides keep only differences and validation rejects bad input', () => {
    const b = { ...effectiveKeybinds(), 'window.assets': 'Alt+A', 'window.market': null };
    expect(diffFromDefaults(b)).toEqual({ 'window.assets': 'Alt+A', 'window.market': null });
    expect(effectiveKeybinds({ 'window.assets': 'Alt+A' })['window.assets']).toBe('Alt+A');
    expect(validateOverrides({ 'window.assets': 'alt+a', 'window.inventory': 'Alt+H' })).toEqual({ ok: true, overrides: { 'window.assets': 'Alt+A' } });
    expect(validateOverrides({ 'window.assets': 'Alt+D' })).toMatchObject({ ok: false, reason: 'reserved' });
    expect(validateOverrides({ 'module.weapon5': 'F5' })).toEqual({ ok: true, overrides: {} });
    expect(validateOverrides({ 'module.weapon6': 'F7' })).toMatchObject({ ok: false, reason: 'reserved' });
    expect(validateOverrides({ 'no.such': 'Alt+Z' })).toMatchObject({ ok: false, reason: 'unknownAction' });
    expect(validateOverrides({ 'window.assets': 'Hyper+Q' })).toMatchObject({ ok: false, reason: 'badCombo' });
  });
});
