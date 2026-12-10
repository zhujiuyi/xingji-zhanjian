import { describe, expect, it } from 'vitest';
import { dist } from '@xj/shared/math/vec3';
import { lifengLayout } from '@xj/shared/world/systemLayout';

const LIFENG = lifengLayout();
import { STEP_BUDGET_MS } from '../src/game';
import { isLocked } from '../src/space/targeting';
import { validateMove } from '../src/space/movement';
import { makeSystem, offset, pack, run, seededRng, spawnPlayer } from './helpers';

describe('M0 验收', () => {
  it('100 ships battle step under budget', () => {
    const sys = makeSystem(seededRng(7));
    spawnPlayer(sys, 'fit_spear_std', offset(-60_000));
    const fits = ['fit_spear_std', 'fit_axe_std', 'fit_longji_std'];
    const npcs = ['npc_raider', 'npc_waylayer', 'npc_blade_tooth'];
    for (let i = 0; i < 10; i++) {
      sys.ai.createSquadron(sys, { name: `友${i}`, owner: null, side: 'player', fitting: fits[i % 3], count: 5, pos: offset(-5_000, 0, i * 1_500) });
      const n = pack.npcs[npcs[i % 3]];
      sys.ai.createSquadron(sys, {
        name: `敌${i}`,
        owner: null,
        side: 'unflagged',
        fitting: n.fitting,
        count: 5,
        pos: offset(5_000, 0, i * 1_500),
        npcKey: n.key,
        bounty: n.bounty,
        skillLevel: 2,
      });
    }
    expect(sys.ships().length).toBe(101);
    let max = 0;
    let fires = 0;
    for (let i = 0; i < 60; i++) {
      const r = sys.step(1);
      max = Math.max(max, r.durationMs);
      fires += r.combat.filter((e) => e.kind === 'fire' || e.kind === 'missileVolley').length;
    }
    expect(fires).toBeGreaterThan(100); // 确实打起来了
    expect(max).toBeLessThan(STEP_BUDGET_MS);
  });

  it('m0 acceptance: clear tier-1 anomaly with wingmen', () => {
    const sys = makeSystem(seededRng(11));
    const anomaly = LIFENG.anomalies[0].pos;
    sys.sites.spawnSite(sys, 'anomaly_unflagged_t1', anomaly);
    // 长戟和两个中队从 30 km 外接近，四个主动槽用于同时牵制本波敌人。
    const fit = pack.fittings.fit_longji_std;
    const me = sys.spawnShip({
      shipType: fit.shipType,
      modules: [...fit.modules.filter((key) => key !== 'afterburner_m'), ...Array<string>(4).fill('warp_disruptor')],
      owner: 1, side: 'player', isPlayerShip: true,
      pos: { x: anomaly.x - 30_000, y: anomaly.y, z: anomaly.z },
    });
    for (const [fit, count, name] of [
      ['fit_axe_std', 2, '斧钺中队'],
      ['fit_longji_std', 1, '长戟中队'],
    ] as const) {
      sys.ai.createSquadron(sys, {
        name,
        owner: 1,
        side: 'player',
        fitting: fit,
        count,
        pos: { x: me.pos.x - 1_000, y: me.pos.y, z: me.pos.z },
        order: { kind: 'follow', shipId: me.id },
      });
    }
    sys.issueMove(me.id, { kind: 'approach', target: [...sys.entities.values()].find((e) => e.kind === 'beacon')!.id });
    let cleared = 0;
    for (let i = 0; i < 900 && !cleared; i++) {
      // 玩家锁敌并阻止撤退，再和僚舰集火。
      const enemies = sys.ships().filter((s) => s.side === 'unflagged').sort((a, b) => dist(a.pos, me.pos) - dist(b.pos, me.pos));
      for (const enemy of enemies) if (!me.locks.some((lock) => lock.targetId === enemy.id)) sys.lock(me.id, enemy.id);
      const disruptors = me.modules.filter((module) => module.type.family === 'warpDisruptor');
      const disrupted = new Set(disruptors.filter((module) => module.active).map((module) => module.targetId));
      for (const module of disruptors) {
        if (module.active) continue;
        const target = enemies.find((enemy) => isLocked(sys, me, enemy.id) && !disrupted.has(enemy.id));
        if (target && sys.activateModule(me.id, module.slot, target.id) === null) disrupted.add(target.id);
      }
      if (me.activeTarget != null) {
        for (const m of me.modules) if (!m.active && m.type.slotType === 'weapon') sys.activateModule(me.id, m.slot);
        if (i % 10 === 0) sys.ai.quickOrder(sys, 1, 'focusMyTarget');
        if (me.cmd.kind !== 'orbit' || me.cmd.target !== me.activeTarget) sys.issueMove(me.id, { kind: 'orbit', target: me.activeTarget, radius: 5_000 });
      }
      const r = sys.step(1);
      const c = r.combat.find((e) => e.kind === 'siteCleared');
      if (c && c.kind === 'siteCleared') cleared = c.bountyTotal;
      expect(sys.ship(me.id)).toBeDefined(); // 座舰不应被击毁
    }
    expect(cleared).toBe(8_400);
    expect(sys.wallets.get(1)).toBe(8_400);
  });

  it('holds a damaged raider in the system with an active warp disruptor', () => {
    const sys = makeSystem(seededRng(11));
    const ship = sys.spawnShip({
      shipType: 'long_ji', modules: ['warp_disruptor'], pos: offset(0), side: 'player',
      owner: 1, isPlayerShip: true,
    });
    const raiderSquad = sys.ai.createSquadron(sys, {
      name: '受损劫掠艇', owner: null, side: 'unflagged', fitting: pack.npcs.npc_raider.fitting,
      count: 1, pos: offset(12_000), npcKey: 'npc_raider', skillLevel: 2,
    });
    const raider = sys.ship(raiderSquad.shipIds[0])!;
    const destination = [...sys.entities.values()].find((entity) => entity.kind === 'celestial'
      && dist(entity.pos, raider.pos) > 150_000)!;
    const disruptor = ship.modules.find((module) => module.type.family === 'warpDisruptor')!;
    expect(sys.lock(ship.id, raider.id)).toBeNull();
    run(sys, 8);
    expect(isLocked(sys, ship, raider.id)).toBe(true);
    expect(sys.activateModule(ship.id, disruptor.slot, raider.id)).toBeNull();

    // 座舰保持停火，避免集火击毁敌舰后无法单独观测撤退限制。
    raider.hp = { shield: 0, armor: 0, structure: raider.hpMax.structure * 0.2 };
    run(sys, 1);
    expect(sys.ship(raider.id)).toBe(raider);
    expect(raider.warp).toBeNull();
    expect(validateMove(sys, raider, { kind: 'warp', target: destination.id, landing: 0 })?.code).toBe('WARP_SCRAMBLED');
  });
});
