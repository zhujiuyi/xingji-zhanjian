import { expect, it } from 'vitest';
import { indexSupplyCoverage } from './supplyCoverage';

it('shows controlled systems separately from a local dock and a fleet that carries its own supplies', () => {
  const dock = { kind: 'forwardDock' as const, stationId: 801, name: '前线坞', systemId: 2, rangeM: 50000 };
  const convoy = { kind: 'supplyFleet' as const, fleetId: 9, name: '运输队', systemId: 2 };
  const coverage = indexSupplyCoverage({ territories: [1], sources: [dock, convoy] });
  expect(coverage.get(1)).toEqual({ territory: true, sources: [] });
  expect(coverage.get(2)).toEqual({ territory: false, sources: [dock, convoy] });
});
