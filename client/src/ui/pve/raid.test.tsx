import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { RaidQueryResult } from '@xj/shared/pve/raidTypes';
import { loadStarMap } from '@xj/shared/world/starMap';
import { RaidContent } from './RaidPanel';

const [origin, neighbor] = Object.values(loadStarMap().systems);
const template = {
  key: 'silent_foundry', name: '沉寂铸造厂', classes: ['frigate' as const], lockoutUntil: Date.now() + 60_000,
  stages: [{ name: '外围炮阵', guidance: '60 秒内摧毁护盾节点。' }],
};
const instance = { id: 3, templateKey: template.key, leaderId: 9, systemId: origin.id, privateSystemId: 3_000_000_001, stage: 0, status: 'forming' };
const rules = { templates: [template], keyItem: 'coordinate_key', maxPlayers: 5, maxNpcShips: 6, lifetimeS: 5400 };

function render(data: RaidQueryResult, location = { systemId: origin.id, stationId: null as number | null }, characterId = 7) {
  return renderToStaticMarkup(<RaidContent data={data} ctx={{
    location, characterId, shipClass: 'frigate', busy: false, run: vi.fn(),
  }} refresh={vi.fn()} />);
}

it('shows the opening requirements and the selected template’s phases and reward lockout', () => {
  const html = render({ ...rules, instances: [{ id: 2, templateKey: template.key, systemId: origin.id, stage: 1, status: 'active' }] });
  expect(html).toContain('沉寂铸造厂');
  expect(html).toContain('5 名玩家上限');
  expect(html).toContain('6 艘随行 NPC 上限');
  expect(html).toContain('开启后有效 90 分钟');
  expect(html).toContain('护卫舰');
  expect(html).toContain('首领奖励锁定至');
  expect(html).toContain('60 秒内摧毁护盾节点。');
  expect(html).toContain('<button type="button" title="从当前舰船货舱扣除 1 把坐标密钥">消耗 1 把坐标密钥开启</button>');
});

it('lets an invitee accept at the undocked entrance and find the route from another system', () => {
  const data = { ...rules, instances: [{ ...instance, invited: true }] };
  expect(render(data)).toContain('>接受邀请</button>');
  expect(render(data, { systemId: origin.id, stationId: 1 })).toContain('离站后可接受邀请');
  const away = render(data, { systemId: neighbor.id, stationId: null });
  expect(away).toContain('>设为目的地</button>');
  expect(away).not.toContain('>接受邀请</button>');
});

it('shows the forming leader the eligible NPC fleets returned by the server', () => {
  const data = { ...rules, instances: [instance], fleets: [{ id: 8, name: '边军分队', ships: 4 }] };
  const html = render(data, undefined, instance.leaderId);
  expect(html).toContain('随行 NPC 舰队');
  expect(html).toContain('<option value="8">边军分队（4 艘）</option>');
  expect(html).toContain('>进入并开始</button>');
});

it('shows fight progress and an exit for an active participant inside the instance', () => {
  const html = render({ ...rules, instances: [{ ...instance, status: 'active', inside: true, stage: 1, wave: 2, waves: 3,
    remaining: 2, objectiveUntil: Date.now() + 30_000, npcShips: 3, difficulty: 1.3 }] }, { systemId: instance.privateSystemId, stationId: null });
  expect(html).toContain('进行中');
  expect(html).toContain('第 1 阶段 · 外围炮阵');
  expect(html).toContain('第 2/3 波');
  expect(html).toContain('剩余目标 2');
  expect(html).toContain('目标倒计时');
  expect(html).toContain('难度 1.3 倍');
  expect(html).toContain('离开团队空间');
});

it('shows the earned drop and claim action when docked after clearing the instance', () => {
  const data = { ...rules, instances: [{ ...instance, status: 'cleared', stage: 3,
    reward: { claimed: false, drops: [{ typeKey: 'coordinate_key', quantity: 1 }] } }] };
  const space = render(data);
  expect(space).toContain('停靠空间站后可领取');
  expect(space).not.toContain('>领取奖励</button>');
  const docked = render(data, { systemId: origin.id, stationId: 1 });
  expect(docked).toContain('已通关');
  expect(docked).toContain('坐标密钥 × 1');
  expect(docked).toContain('>领取奖励</button>');
});
