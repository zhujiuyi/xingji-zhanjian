import { describe, expect, it } from 'vitest';
import type { ItemView } from '@xj/shared/asset/types';
import type { ConfigPack, ItemType } from '@xj/shared/config/types';
import { unreadBadge } from './notify/NotifyBell';
import {
  EXTRA_ALT_WINDOWS,
  itemWindowActions,
  openWindowIntent,
  runItemWindowAction,
  SIDE_MENU_WINDOWS,
  takeWindowIntent,
  toggleWindowKey,
  useUi,
  windowForAltKey,
} from '../state/store';

const itemType = (key: string, category: ItemType['category'], extra: Partial<ItemType> = {}): ItemType => ({
  key,
  category,
  volume: 1,
  basePrice: 100,
  stackable: true,
  icon: key,
  npcTrade: 'buySell',
  tradable: true,
  ...extra,
});
const pack = {
  items: {
    gun: itemType('gun', 'module'),
    rock: itemType('rock', 'ore', { npcTrade: 'buyOnly' }),
    crate: itemType('crate', 'crate', { tradable: false }),
    spear: itemType('spear', 'ship'),
  },
  ships: {} as ConfigPack['ships'],
};
const item = (id: number, typeKey: string, extra: Partial<ItemView> = {}): ItemView => ({
  id,
  typeKey,
  quantity: 10,
  packaged: false,
  bound: false,
  unitVolume: 1,
  location: { kind: 'hangar', stationId: 60_000_001 },
  ...extra,
});
const byLabel = (list: ReturnType<typeof itemWindowActions>, label: string) => list.find((a) => a.label === label)!;

describe('side menu (M2)', () => {
  it('side menu opens market industry contract wallet windows', () => {
    // 侧边主菜单项和 Alt 快捷键
    const hk = Object.fromEntries(SIDE_MENU_WINDOWS.map((w) => [w.key, w.hotkey]));
    expect(hk).toMatchObject({ market: 'Alt+R', industry: 'Alt+J', contracts: 'Alt+K', inventory: 'Alt+H' });
    expect(windowForAltKey('KeyR')).toBe('market');
    expect(windowForAltKey('KeyJ')).toBe('industry');
    expect(windowForAltKey('KeyK')).toBe('contracts');
    expect(windowForAltKey('KeyM')).toBeNull(); // 星图另行处理

    // 点菜单项 / 顶部游戏币：开关窗口
    const w0 = useUi.getState().windows;
    expect([w0.market, w0.industry, w0.contracts, w0.wallet]).toEqual([false, false, false, false]);
    for (const k of ['market', 'industry', 'contracts', 'wallet'] as const) toggleWindowKey(k);
    const w1 = useUi.getState().windows;
    expect([w1.market, w1.industry, w1.contracts, w1.wallet]).toEqual([true, true, true, true]);
    toggleWindowKey('wallet');
    expect(useUi.getState().windows.wallet).toBe(false);
    expect(useUi.getState().windows.inventory).toBe(false); // 其他窗口不受影响

    // 带意图打开：窗口取走意图后清除
    toggleWindowKey('market');
    openWindowIntent('market', { typeKey: 'gun', sellItemId: 7 });
    expect(useUi.getState().windows.market).toBe(true);
    expect(takeWindowIntent('market')).toEqual({ typeKey: 'gun', sellItemId: 7 });
    expect(takeWindowIntent('market')).toBeUndefined();

    // 物品右键：在市场出售 / 查看市场详情 / 创建合同 / 精炼
    const gun = itemWindowActions(item(1, 'gun'), pack);
    expect(gun.map((a) => a.label)).toEqual(['在市场出售', '查看市场详情', '创建合同', '精炼']);
    expect(byLabel(gun, '在市场出售').disabled).toBeNull();
    expect(byLabel(gun, '创建合同').disabled).toBeNull();
    expect(byLabel(gun, '精炼').disabled).toBe('只有矿石可以精炼');
    expect(byLabel(itemWindowActions(item(2, 'gun', { bound: true }), pack), '在市场出售').disabled).toBe('绑定物品不能交易');
    expect(byLabel(itemWindowActions(item(3, 'crate'), pack), '创建合同').disabled).toBe('这个物品不能交易');
    expect(byLabel(itemWindowActions(item(4, 'spear'), pack), '在市场出售').disabled).toBe('舰船要先打包');
    expect(byLabel(itemWindowActions(item(5, 'gun', { location: { kind: 'cargo', shipId: 9 } }), pack), '在市场出售').disabled).toBe('先把物品移到空间站机库');

    const rock = itemWindowActions(item(6, 'rock'), pack, [6, 8]);
    expect(byLabel(rock, '精炼').disabled).toBeNull();
    runItemWindowAction(byLabel(rock, '精炼'));
    expect(useUi.getState().windows.industry).toBe(true);
    expect(useUi.getState().windowIntent.industry).toEqual({ tab: 'refine', itemIds: [6, 8] });
    runItemWindowAction(byLabel(gun, '创建合同'));
    expect(useUi.getState().windowIntent.contracts).toEqual({ createWithItemIds: [1] });
  });
});

describe('side menu (M4)', () => {
  it('side menu opens skills faction corp missions exploration contacts windows', () => {
    const hk = Object.fromEntries(SIDE_MENU_WINDOWS.map((w) => [w.key, w.hotkey]));
    expect(hk).toMatchObject({ skills: 'Alt+S', faction: 'Alt+L', corp: 'Alt+O', missions: 'Alt+Q', exploration: 'Alt+X', contacts: 'Alt+N' });
    // 快捷键不重复
    const codes = SIDE_MENU_WINDOWS.map((w) => w.code).filter((c) => c != null);
    expect(new Set(codes).size).toBe(codes.length);
    expect(windowForAltKey('KeyS')).toBe('skills');
    expect(windowForAltKey('KeyL')).toBe('faction');
    expect(windowForAltKey('KeyO')).toBe('corp');
    expect(windowForAltKey('KeyQ')).toBe('missions');
    expect(windowForAltKey('KeyX')).toBe('exploration');
    expect(windowForAltKey('KeyN')).toBe('contacts');
    const keys = ['skills', 'faction', 'corp', 'missions', 'exploration', 'contacts'] as const;
    for (const k of keys) expect(useUi.getState().windows[k]).toBe(false);
    for (const k of keys) toggleWindowKey(k);
    for (const k of keys) expect(useUi.getState().windows[k]).toBe(true);
    for (const k of keys) toggleWindowKey(k);
    for (const k of keys) expect(useUi.getState().windows[k]).toBe(false);
    // 侧边菜单顶部的可用贡献：未加载为 null
    expect(useUi.getState().contribution).toBeNull();
  });
});

describe('side menu (M5)', () => {
  it('side menu opens territory window with Alt+T and structure window by intent', () => {
    const order = SIDE_MENU_WINDOWS.map((w) => w.key);
    // 《操作与界面设计》3.8：领地排在势力之后、军团之前
    expect(order.indexOf('territory')).toBe(order.indexOf('faction') + 1);
    expect(order.indexOf('corp')).toBe(order.indexOf('territory') + 1);
    expect(SIDE_MENU_WINDOWS.find((w) => w.key === 'territory')).toMatchObject({ label: '领地', hotkey: 'Alt+T', code: 'KeyT' });
    const codes = SIDE_MENU_WINDOWS.map((w) => w.code).filter((c) => c != null);
    expect(new Set(codes).size).toBe(codes.length);
    expect(windowForAltKey('KeyT')).toBe('territory');
    // 建筑管理窗口不进侧边菜单
    expect(order).not.toContain('structure');

    expect(useUi.getState().windows.territory).toBe(false);
    toggleWindowKey('territory');
    expect(useUi.getState().windows.territory).toBe(true);
    toggleWindowKey('territory');
    expect(useUi.getState().windows.territory).toBe(false);

    openWindowIntent('territory', { tab: 'planetDev', planetId: 40_000_001 });
    expect(useUi.getState().windows.territory).toBe(true);
    expect(takeWindowIntent('territory')).toEqual({ tab: 'planetDev', planetId: 40_000_001 });
    openWindowIntent('structure', { structureId: 5 });
    expect(useUi.getState().windows.structure).toBe(true);
    expect(takeWindowIntent('structure')).toEqual({ structureId: 5 });
    expect(useUi.getState().dataVersion).toMatchObject({ territory: 0, colony: 0, structure: 0 });
  });
});

describe('side menu (M6)', () => {
  it('Alt+V opens notification center and faction window takes tab intent', () => {
    // 通知中心不进侧边菜单，入口是右下角铃铛；Alt+V 不和侧边菜单快捷键冲突
    expect(SIDE_MENU_WINDOWS.map((w) => w.key)).not.toContain('notifications');
    expect(EXTRA_ALT_WINDOWS.find((w) => w.key === 'notifications')).toMatchObject({ hotkey: 'Alt+V', code: 'KeyV' });
    const codes = [...SIDE_MENU_WINDOWS, ...EXTRA_ALT_WINDOWS].map((w) => w.code).filter((c) => c != null);
    expect(new Set(codes).size).toBe(codes.length);
    expect(windowForAltKey('KeyV')).toBe('notifications');
    expect(useUi.getState().windows.notifications).toBe(false);
    toggleWindowKey('notifications');
    expect(useUi.getState().windows.notifications).toBe(true);
    toggleWindowKey('notifications');
    expect(useUi.getState().windows.notifications).toBe(false);
    expect(useUi.getState().notifyUnread).toBe(0);
    expect([unreadBadge(0), unreadBadge(7), unreadBadge(120)]).toEqual([null, '7', '99+']);

    openWindowIntent('faction', { tab: 'nation' });
    expect(useUi.getState().windows.faction).toBe(true);
    expect(takeWindowIntent('faction')).toEqual({ tab: 'nation' });
    openWindowIntent('territory', { tab: 'conscription' });
    expect(takeWindowIntent('territory')).toEqual({ tab: 'conscription' });
  });
});

it('opens the PvE window through the side menu and a free Alt shortcut', () => {
  const entry = SIDE_MENU_WINDOWS.find((window) => window.key === 'pve');
  expect(entry).toMatchObject({ label: 'PvE 活动', hotkey: 'Alt+P', code: 'KeyP' });
  const codes = [...SIDE_MENU_WINDOWS, ...EXTRA_ALT_WINDOWS, { code: 'KeyM' }, { code: 'KeyB' }]
    .flatMap(({ code }) => code == null ? [] : [code]);
  expect(new Set(codes).size).toBe(codes.length);
  expect(windowForAltKey('KeyP')).toBe('pve');
  expect(useUi.getState().windows.pve).toBe(false);
  toggleWindowKey('pve');
  expect(useUi.getState().windows.pve).toBe(true);
  toggleWindowKey('pve');
  expect(useUi.getState().windows.pve).toBe(false);
});
