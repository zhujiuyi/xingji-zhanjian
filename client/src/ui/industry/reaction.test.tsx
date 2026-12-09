import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { ReactionRecipe } from '@xj/shared/resource/reactions';
import { ReactionPanel, type ReactionPanelProps } from './ReactionPanel';

const simple: ReactionRecipe = {
  product: 'carbon_fiber', tier: 'simple', inputs: { grey_iron: 2000 }, outputQuantity: 200, timeS: 3600,
  requiredSkill: { skill: 'reactions', level: 1 },
};
const complex: ReactionRecipe = {
  product: 'phase_lattice', tier: 'complex', inputs: { carbon_fiber: 200 }, outputQuantity: 100, timeS: 7200,
  requiredSkill: { skill: 'complex_reactions', level: 1 },
};

function render(recipe: ReactionRecipe, jobs: NonNullable<ReactionPanelProps['data']>['jobs'] = []) {
  return renderToStaticMarkup(<ReactionPanel
    config={{ highSecurityNpcTimeMultiplier: 1.2, recipes: { [recipe.product]: recipe } }}
    data={{ lines: 3, jobs, stations: [{ stationId: 1, name: '试验反应炉', kind: 'npc', band: 'high' }] }}
    quote={vi.fn()} start={vi.fn()} onChanged={vi.fn()} />);
}

it('shows an independent reaction queue and the slower NPC high-security estimate while awaiting the quote', () => {
  const html = render(simple, [{ id: 1, product: simple.product, stationId: 1, runs: 1,
    startedAt: Date.now(), endsAt: Date.now() + 3600000, status: 'active', materials: simple.inputs, fee: 800 }]);
  expect(html).toContain('反应线 1 / 3');
  expect(html).toContain('试验反应炉');
  expect(html).toContain('化学反应 1 级');
  expect(html).toContain('2,000');
  expect(html).toContain('耗时 1:12:00');
  expect(html).toContain('正在获取报价');
  expect(html).toContain('<button type="button" class="ind-go" disabled="">开始反应</button>');
});

it('shows the facility restriction before quoting a complex recipe at a high-security station', () => {
  const html = render(complex);
  expect(html).toContain('复合反应需要在低安或无安开工');
  expect(html).toContain('每批产出 100');
  expect(html).not.toContain('正在获取报价');
});
