import { create } from 'zustand';
import type { SupplyCoverageView } from '@xj/shared/military/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../game/actions';
import { useUi } from '../state/store';

export const SUPPLY_COVER_COLORS = { territory: '#52D6A4', local: '#82C8FF', fleet: '#FFC36D' } as const;

export interface SystemSupplyCoverage {
  territory: boolean;
  sources: SupplyCoverageView['sources'];
}

export function indexSupplyCoverage(view: SupplyCoverageView): Map<number, SystemSupplyCoverage> {
  const result = new Map<number, SystemSupplyCoverage>();
  for (const systemId of view.territories) result.set(systemId, { territory: true, sources: [] });
  for (const source of view.sources) {
    const coverage = result.get(source.systemId) ?? { territory: false, sources: [] };
    coverage.sources.push(source);
    result.set(source.systemId, coverage);
  }
  return result;
}

export const useSupplyCoverage = create<{
  show: boolean;
  viewer: number | null;
  systems: Map<number, SystemSupplyCoverage>;
  status: 'idle' | 'loading' | 'ready' | 'error';
}>(() => ({ show: false, viewer: null, systems: new Map(), status: 'idle' }));

let requestVersion = 0;

export async function refreshSupplyCoverage(viewer: number): Promise<void> {
  const version = ++requestVersion;
  if (useSupplyCoverage.getState().viewer !== viewer) useSupplyCoverage.setState({ viewer, systems: new Map(), status: 'loading' });
  const response = await act.conn.request(MsgType.SupplySettings, { coverage: true });
  if (requestVersion !== version || useUi.getState().characterId !== viewer) return;
  if (!response.ok) {
    useSupplyCoverage.setState({ status: 'error' });
    return;
  }
  useSupplyCoverage.setState({ systems: indexSupplyCoverage(response.payload as SupplyCoverageView), status: 'ready' });
}
