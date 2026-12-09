import { FACTION_NAME, type FactionKey } from '../config/types';

export const PORTRAIT_STYLES = ['male', 'female'] as const;
export const PORTRAIT_NUMBERS = [1, 2, 3, 4, 5, 6] as const;
export type PortraitKey = `${typeof PORTRAIT_STYLES[number]}-${typeof PORTRAIT_NUMBERS[number]}`;
export const DEFAULT_PORTRAIT: PortraitKey = 'male-1';

export const PORTRAIT_CHANGE_PRICE = 25_000;
export const COLLECTION_VOUCHER = 'appearance_collectible';
export const TEAM_SPACE_VOUCHER = 'raid_appearance';

export function isPortraitKey(value: unknown): value is PortraitKey {
  return typeof value === 'string' && /^(male|female)-[1-6]$/.test(value);
}

export function portraitAssetName(faction: FactionKey, portrait: PortraitKey): string {
  const [style, index] = portrait.split('-');
  return `玩家头像_${FACTION_NAME[faction]}_${style === 'male' ? '男' : '女'}_${index}`;
}

export const paintVoucherKey = (paint: FactionKey): string => `paint_voucher_${paint}`;

export interface PaintShipView {
  id: number;
  typeKey: string;
  name: string | null;
  paint: string;
  active: boolean;
  compatible: FactionKey[];
}

export interface AppearanceView {
  faction: FactionKey;
  portrait: PortraitKey;
  portraitChangePrice: number;
  stationId: number | null;
  paints: FactionKey[];
  offers: { paint: FactionKey; price: number }[];
  vouchers: { id: number; typeKey: string; quantity: number; paints: FactionKey[] }[];
  ships: PaintShipView[];
}
