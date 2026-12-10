import { expect, it } from 'vitest';
import type { ModuleState } from '@xj/shared/protocol/messages';
import { rackGroups } from './moduleRack';

it('groups matching weapons in rack order and keeps manually split weapons separate', () => {
  const modules = [
    { key: 'rapid_gun_s', slot: 0 },
    { key: 'rapid_gun_s', slot: 1 },
    { key: 'afterburner_s', slot: 2 },
  ] as ModuleState[];
  expect(rackGroups({ modules }, { order: [1, 0], split: [], single: [] }).weapon).toEqual([[1, 0]]);
  expect(rackGroups({ modules }, { order: [1, 0], split: ['rapid_gun_s'], single: [] }).weapon).toEqual([[1], [0]]);
});
