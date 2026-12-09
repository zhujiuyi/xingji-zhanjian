import { MsgType } from '@xj/shared/protocol/messages';
import type { WorldEventQueryResult } from '@xj/shared/pve/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { PveRows } from './PveWindow';
import { WorldEventPrizes } from './WorldEventDetails';
import { loadPvePanel } from './pveState';

const map = loadStarMap();
const system = Object.values(map.systems)[0];

it.each([
  {
    tab: 'threat',
    message: MsgType.ThreatQuery,
    data: { units: [{ key: 'npc_raider', name: '劫掠艇', faction: 'unflagged', role: 'raider', bounty: 600 }] },
    cells: ['劫掠艇', '无旗者', '袭扰', '600 币'],
    emptyData: { units: [] },
    empty: '暂无已登记的原住威胁。',
  },
  {
    tab: 'anomaly',
    message: MsgType.AnomalyQuery,
    data: { sites: [{ id: 7, systemId: system.id, name: '边境据点', tier: 2 }] },
    cells: ['边境据点', system.name, '2 级'],
    emptyData: { sites: [] },
    empty: '当前星系暂无异常空间。',
  },
  {
    tab: 'worldEvent',
    message: MsgType.WorldEventQuery,
    data: { events: [{ id: 9, kind: '大劫掠', stage: '集结', systemIds: [system.id], stageEndsAt: Date.UTC(2031, 5, 1, 10) }] },
    cells: ['大劫掠', '集结', system.name, '2031'],
    emptyData: { events: [] },
    empty: '当前没有世界事件。',
  },
  {
    tab: 'raid',
    message: MsgType.RaidQuery,
    data: { instances: [{ id: 1, templateKey: '沉寂铸造厂', systemId: system.id, stage: 2, status: '进行中' }] },
    cells: ['沉寂铸造厂', system.name, '2', '进行中'],
    emptyData: { instances: [] },
    empty: '你还没有参加团队空间。',
  },
] as const)('$tab requests its own data and shows the response or empty state', async ({ tab, message, data, cells, emptyData, empty }) => {
  const request = vi.fn().mockResolvedValueOnce({ ok: true, payload: data }).mockResolvedValueOnce({ ok: true, payload: emptyData });
  const panel = await loadPvePanel(tab, request);
  expect(request).toHaveBeenNthCalledWith(1, message);
  expect(panel?.rows).toHaveLength(1);
  for (const [index, cell] of cells.entries()) expect(panel!.rows[0].cells[index]).toContain(cell);
  expect(renderToStaticMarkup(<PveRows tab={tab} rows={panel!.rows} />)).toContain(cells[0]);

  const emptyPanel = await loadPvePanel(tab, request);
  expect(request).toHaveBeenNthCalledWith(2, message);
  expect(emptyPanel?.rows).toEqual([]);
  expect(renderToStaticMarkup(<PveRows tab={tab} rows={emptyPanel!.rows} />)).toContain(empty);
});

it('renders an announced event and an active siege with their fronts and personal score', async () => {
  const planet = map.planets[system.planetIds[0]];
  const dueAt = Date.UTC(2031, 5, 2, 10);
  const payload: WorldEventQueryResult = {
    events: [
      {
        id: 10, kind: 'raid', stage: 'omen', systemIds: [system.id], stageEndsAt: dueAt, startsAt: dueAt,
        fronts: [{ systemId: system.id, stage: 'outbreak', dueAt }], targets: [], score: 0,
      },
      {
        id: 11, kind: 'awakening', stage: 'siege', systemIds: [system.id], stageEndsAt: dueAt,
        fronts: [{ systemId: system.id, stage: 'siege', dueAt, planetId: planet.id }],
        targets: [{ id: 1, name: '苏醒信标', systemId: system.id, remaining: 3, entityId: 70 }], score: 12500.25,
      },
    ],
  };
  const panel = await loadPvePanel('worldEvent', vi.fn().mockResolvedValue({ ok: true, payload }));
  const html = renderToStaticMarkup(<PveRows tab="worldEvent" rows={panel!.rows} />);

  expect(html).toContain('大劫掠');
  expect(html).toContain('预兆');
  expect(html).toContain('待爆发');
  expect(html).toContain('预计爆发');
  expect(html).toContain('守墓者苏醒');
  expect(html).toContain(`围困 ${planet.name}`);
  expect(html).toContain('截止');
  expect(html).toContain(`苏醒信标 · ${system.name} · 剩余 3`);
  expect(html).toContain('12,500.25');
});

it('shows earned tiers and titles when the last active event ends', async () => {
  const payload: WorldEventQueryResult = {
    events: [],
    prizes: [
      { eventId: 11, kind: 'swarm', rank: 3, title: '荒巢潮·首功' },
      { eventId: 10, kind: 'raid', rank: 1, title: null },
    ],
  };
  const panel = await loadPvePanel('worldEvent', vi.fn().mockResolvedValue({ ok: true, payload }));
  expect(panel?.rows).toEqual([]);
  const html = renderToStaticMarkup(<WorldEventPrizes prizes={panel!.prizes!} />);
  expect(html).toContain('荒巢潮 #11 · 首功');
  expect(html).toContain('称号「荒巢潮·首功」');
  expect(html).toContain('大劫掠 #10 · 参与');
});
