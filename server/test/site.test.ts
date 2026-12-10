import { describe, expect, it } from 'vitest';
import { dealDamage } from '../src/space/combat';
import { makeSystem, offset, run, spawnPlayer } from './helpers';

const lethalDamage = { kin: 1_000_000, therm: 0, exp: 0, cor: 0 };

describe('anomaly site', () => {
  it('second wave spawns after first cleared', () => {
    const sys = makeSystem();
    const me = spawnPlayer(sys, 'fit_spear_std', offset(-400_000));
    const id = sys.sites.spawnSite(sys, 'anomaly_unflagged_t1', offset(0));
    run(sys, 1);
    expect(sys.sites.list().find((s) => s.id === id)?.wave).toBe(1);
    expect(sys.ships().filter((s) => s.side === 'unflagged').map((ship) => ship.npcKey)).toEqual(['npc_story_training_raider']);
    for (const s of sys.ships().filter((x) => x.side === 'unflagged')) dealDamage(sys, me, me.id, s, lethalDamage, new Set());
    run(sys, 2);
    expect(sys.ships().filter((s) => s.side === 'unflagged')).toHaveLength(0);
    run(sys, 6);
    const wave2 = sys.ships().filter((s) => s.side === 'unflagged');
    expect(wave2.map((ship) => ship.npcKey)).toEqual(['npc_story_training_raider', 'npc_story_training_raider']);
  });

  it('clearing site credits 8400 bounty', () => {
    const sys = makeSystem(() => 0);
    const me = spawnPlayer(sys, 'fit_spear_std', offset(-400_000));
    sys.sites.spawnSite(sys, 'anomaly_unflagged_t1', offset(0));
    let cleared: { bountyTotal: number } | undefined;
    for (let i = 0; i < 30 && !cleared; i++) {
      for (const s of sys.ships().filter((x) => x.side === 'unflagged')) dealDamage(sys, me, me.id, s, lethalDamage, new Set());
      const r = sys.step(1);
      cleared = r.combat.find((e) => e.kind === 'siteCleared') as { bountyTotal: number } | undefined;
    }
    expect(cleared?.bountyTotal).toBe(8_400);
    expect(sys.wallets.get(1)).toBe(8_400);
  });
});
