import { describe, expect, it } from 'vitest';
import { destroyShip } from '../src/space/combat';
import { makeSystem, offset, run, spawnPlayer } from './helpers';

describe('anomaly site', () => {
  it('second wave spawns after first cleared', () => {
    const sys = makeSystem();
    spawnPlayer(sys, 'fit_spear_std', offset(-400_000));
    const id = sys.sites.spawnSite(sys, 'anomaly_unflagged_t1', offset(0));
    run(sys, 1);
    expect(sys.sites.list().find((s) => s.id === id)?.wave).toBe(1);
    expect(sys.ships().filter((s) => s.side === 'unflagged')).toHaveLength(6);
    for (const s of sys.ships().filter((x) => x.side === 'unflagged')) sys.removeEntity(s.id);
    run(sys, 2);
    expect(sys.ships().filter((s) => s.side === 'unflagged')).toHaveLength(0);
    run(sys, 6);
    const wave2 = sys.ships().filter((s) => s.side === 'unflagged');
    expect(wave2).toHaveLength(4);
    expect(wave2.every((s) => s.npcKey === 'npc_blade_tooth')).toBe(true);
  });

  it('clearing site credits 8400 bounty', () => {
    const sys = makeSystem(() => 0);
    const me = spawnPlayer(sys, 'fit_spear_std', offset(-400_000));
    sys.sites.spawnSite(sys, 'anomaly_unflagged_t1', offset(0));
    let cleared: { bountyTotal: number } | undefined;
    for (let i = 0; i < 30 && !cleared; i++) {
      // 每步把刷出来的敌舰记在玩家名下击毁
      for (const s of sys.ships().filter((x) => x.side === 'unflagged')) destroyShip(sys, s, me);
      const r = sys.step(1);
      cleared = r.combat.find((e) => e.kind === 'siteCleared') as { bountyTotal: number } | undefined;
    }
    expect(cleared?.bountyTotal).toBe(8_400);
    expect(sys.wallets.get('p1')).toBe(8_400);
  });
});
