import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { PveRows } from './PveWindow';
import { loadPveRows } from './pveState';

const system = Object.values(loadStarMap().systems)[0];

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
  const rows = await loadPveRows(tab, request);
  expect(request).toHaveBeenNthCalledWith(1, message);
  expect(rows).toHaveLength(1);
  for (const [index, cell] of cells.entries()) expect(rows![0].cells[index]).toContain(cell);
  expect(renderToStaticMarkup(<PveRows tab={tab} rows={rows!} />)).toContain(cells[0]);

  const emptyRows = await loadPveRows(tab, request);
  expect(request).toHaveBeenNthCalledWith(2, message);
  expect(emptyRows).toEqual([]);
  expect(renderToStaticMarkup(<PveRows tab={tab} rows={emptyRows!} />)).toContain(empty);
});
