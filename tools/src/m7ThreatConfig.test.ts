import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { NpcGroup } from '@xj/shared/config/types';
import { buildConfigAndMap } from './configBuilder';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { pack } = buildConfigAndMap(resolve(root, 'config'), { assetDir: resolve(root, '素材') });

const rosters: Record<NpcGroup, string[]> = {
  unflagged: [
    'npc_raider', 'npc_waylayer', 'npc_blade_tooth', 'npc_cargo_taker', 'npc_venom_tongue',
    'npc_butcher', 'npc_anvil', 'npc_unflagged_turret', 'npc_red_beak', 'npc_anchor_head', 'npc_ember_deacon',
    'npc_ash_waylayer', 'npc_ash_venom_tongue', 'npc_ash_butcher', 'npc_ash_butcher_elite',
  ],
  keeper: [
    'npc_keeper_sentry', 'npc_keeper_mender', 'npc_keeper_gatekeeper', 'npc_keeper_inscriber', 'npc_keeper_pillar',
    'npc_keeper_weave_turret', 'npc_keeper_awakening_beacon', 'npc_keeper_foundry_overseer',
    'npc_keeper_ruin_guardian', 'npc_keeper_awakened_colossus',
  ],
  swarm: [
    'npc_swarm_spore', 'npc_swarm_bonegnawer', 'npc_swarm_carapace', 'npc_swarm_acidspitter', 'npc_swarm_hive_guard',
    'npc_swarm_nest_t1', 'npc_swarm_nest_t2', 'npc_swarm_nest_t3', 'npc_swarm_nest_t4', 'npc_swarm_nest_t5',
    'npc_swarm_mother', 'npc_swarm_splitjaw', 'npc_swarm_heart',
  ],
};
const representative: Record<NpcGroup, string[]> = {
  unflagged: ['npc_raider', 'npc_cargo_taker', 'npc_butcher', 'npc_anvil', 'npc_anvil'],
  keeper: ['npc_keeper_sentry', 'npc_keeper_gatekeeper', 'npc_keeper_inscriber', 'npc_keeper_pillar', 'npc_keeper_pillar'],
  swarm: ['npc_swarm_bonegnawer', 'npc_swarm_carapace', 'npc_swarm_acidspitter', 'npc_swarm_hive_guard', 'npc_swarm_hive_guard'],
};

describe('M7 原住威胁配置', () => {
  it('loads the complete rosters and their live fittings and visuals', () => {
    for (const [group, keys] of Object.entries(rosters)) {
      for (const key of keys) {
        const npc = pack.npcs[key];
        expect(npc, key).toMatchObject({ group, visual: expect.any(String), fitting: expect.any(String) });
        expect(pack.ships[pack.fittings[npc.fitting].shipType], key).toBeDefined();
        expect(pack.names[key], key).toBeTruthy();
      }
    }
    expect(pack.fittings[pack.npcs.npc_raider.fitting].modules).toContain('webifier');
    expect(pack.fittings[pack.npcs.npc_waylayer.fitting].modules).toContain('warp_scrambler');
    const repair = pack.fittings[pack.npcs.npc_keeper_mender.fitting];
    expect(repair.bays).toMatchObject({ drone_logistics: 3 });
    expect(repair.modules).toContain('remote_shield_s');
    expect(pack.ships[pack.fittings[pack.npcs.npc_keeper_pillar.fitting].shipType].class).toBe('battleship');
    const spore = pack.npcs.npc_swarm_spore;
    expect(spore.kind).toBe('fighter');
    expect(pack.ships[pack.fittings[spore.fitting].shipType].attributes.signature).toBe(20);
    for (const tier of [1, 2, 3, 4, 5]) {
      expect(pack.npcs[`npc_swarm_nest_t${tier}`]).toMatchObject({
        kind: 'structure',
        visual: `荒巢巢穴_${tier}级`,
        minTier: tier,
        maxTier: tier,
        tactics: { summon: { limit: tier } },
      });
    }
    expect(pack.items.contraband.npcTrade).toBe('buyOnly');
  });

  it('preserves boss guarantees, elite draws, and faction loot tier gates', () => {
    const { npcs } = pack;
    expect(npcs.npc_red_beak).toMatchObject({ gang: 'redCrow', crewGrade: 'elite', bounty: 100_000 });
    expect(npcs.npc_anchor_head).toMatchObject({ gang: 'brokenAnchor', crewGrade: 'elite', bounty: 250_000 });
    expect(npcs.npc_ember_deacon).toMatchObject({ gang: 'ashBrotherhood', crewGrade: 'elite', bounty: 325_000 });
    expect(npcs.npc_ash_butcher_elite).toMatchObject({ gang: 'ashBrotherhood', crewGrade: 'elite', bounty: 52_000 });

    for (const boss of [npcs.npc_red_beak, npcs.npc_ember_deacon]) {
      expect(boss.loot).toMatchObject({
        rolls: 2,
        guaranteed: [
          { typeKey: 'rapid_gun_l_imp', quantity: { min: 2, max: 2 } },
          { typeKey: 'contraband', quantity: { min: 1, max: 1 } },
        ],
      });
      expect(boss.loot?.rollChanceByTier).toBeUndefined();
    }
    expect(npcs.npc_keeper_ruin_guardian.loot).toMatchObject({ rolls: 2, guaranteed: [{ typeKey: 'relic_intact' }] });
    expect(npcs.npc_swarm_splitjaw.loot).toMatchObject({ rolls: 2, guaranteed: [{ typeKey: 'swarm_tissue', quantity: { min: 10, max: 10 } }] });
    expect(npcs.npc_raider.eliteLoot).toMatchObject({ rolls: 2, guaranteed: [{ typeKey: 'rapid_gun_s_imp' }] });
    expect(npcs.npc_raider.eliteLoot?.rollChanceByTier).toBeUndefined();
    expect(npcs.npc_raider.loot?.pool).toEqual(expect.arrayContaining([
      expect.objectContaining({ typeKey: 'implant_qingzhou_basic', minTier: 3, weight: 4 }),
      expect.objectContaining({ typeKey: 'long_gun_s_adv_bpo', minTier: 4, weight: 1, runs: 3 }),
    ]));
    expect(npcs.npc_keeper_sentry.loot?.pool).toEqual(expect.arrayContaining([
      expect.objectContaining({ typeKey: 'relic_intact', minTier: 4 }),
      expect.objectContaining({ typeKey: 'relic_pristine', minTier: 5 }),
    ]));
  });

  it.each(Object.entries(representative))('calibrates %s loot across all five tiers', (_group, keys) => {
    keys.forEach((key, index) => {
      const tier = index + 1;
      const npc = pack.npcs[key];
      const table = npc.loot!;
      const eligible = table.pool.filter((entry) => tier >= (entry.minTier ?? 1) && tier <= (entry.maxTier ?? 5));
      const totalWeight = eligible.reduce((sum, entry) => sum + entry.weight, 0);
      const probability = table.rollChanceByTier![index];
      expect(probability).toBeGreaterThan(0);
      expect(probability).toBeLessThanOrEqual(1);
      let actualExpectation = 0;
      for (const entry of eligible) {
        const item = pack.items[entry.typeKey];
        const product = item.blueprintOf ? pack.ships[item.blueprintOf] : undefined;
        const copyLimit = product ? pack.economy.industry.maxRuns.ship[product.class] : pack.economy.industry.maxRuns.module;
        const unitValue = entry.runs == null ? item.basePrice : (item.basePrice / copyLimit) * entry.runs;
        actualExpectation += probability * table.rolls * (entry.weight / totalWeight) * ((entry.quantity.min + entry.quantity.max) / 2) * unitValue;
      }
      const bounty = npc.bounty * (tier === 5 && npc.crewGrade !== 'elite' ? 2 : 1);
      expect(actualExpectation, `${key} 在第 ${tier} 阶`).toBeCloseTo(bounty * 0.3, 2);
    });
  });
});
