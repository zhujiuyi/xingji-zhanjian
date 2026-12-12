import { create } from 'zustand';
import type { MenuEntry } from '../inventory/widgets';

type ItemMenu = { x: number; y: number; key: string; extra: MenuEntry[] };
interface SourceState {
  menu: ItemMenu | null;
  path: string[];
  info: string | null;
}

const empty: SourceState = { menu: null, path: [], info: null };
export const useSources = create<SourceState>(() => empty);
export const closeSources = () => useSources.setState(empty);

export function showSources(key: string) {
  const path = useSources.getState().path;
  const prior = path.indexOf(key);
  useSources.setState({ ...empty, path: prior < 0 ? [...path, key] : path.slice(0, prior + 1) });
}

export function itemMenuAt(
  e: Pick<MouseEvent, 'clientX' | 'clientY' | 'preventDefault' | 'stopPropagation'>,
  key: string,
  extra: MenuEntry[] = [],
) {
  e.preventDefault();
  e.stopPropagation();
  useSources.setState({ menu: { key, x: e.clientX, y: e.clientY, extra } });
}

export const getEntry = (key: string): MenuEntry => ({
  label: '获取',
  hint: '查看途径',
  group: 2,
  run: () => showSources(key),
});
