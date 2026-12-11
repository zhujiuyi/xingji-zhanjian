import { describe, expect, it } from 'vitest';
import { implantEffects, implantedModule, implantShipModifiers, implantTotal } from '@xj/shared/formulas/implants';
import { MsgType } from '@xj/shared/protocol/messages';
import { createItem } from '../src/db/repos/itemRepo';
import { upsertSkill } from '../src/skills/skillsRepo';
import { pack } from './helpers';
import { makePlayer, startGame, stopGame, TestClient } from './gameHelpers';

describe('植入体与强化剂', () => {
  it('applies weapon-family bonuses and activates a three-piece set including its core', () => {
    const spec = implantShipModifiers(implantEffects(pack.items, ['implant_pojia_kin_basic']));
    const gun = pack.modules.rapid_gun_s;
    expect(implantedModule(gun, spec).damage!.kin).toBeCloseTo(gun.damage!.kin * 1.02);
    const set = Object.values(pack.items).filter((i) => i.implant?.set === 'tiemu');
    const core = set.find((i) => i.implant!.slot === 6)!;
    const pieces = [core, ...set.filter((i) => i !== core).slice(0, 2)];
    const base = pieces
      .flatMap((i) => i.implant!.effects)
      .filter((e) => e.stat === 'armorResist')
      .reduce((n, e) => n + e.value, 0);
    expect(
      implantTotal(
        implantEffects(
          pack.items,
          pieces.map((i) => i.key),
        ),
        'armorResist',
      ),
    ).toBeCloseTo(base + 6);
  });
  it('installs an implant in station, uses a booster from cargo and reads both through the game', async () => {
    const g = await startGame({ tickMs: 0 });
    let c: TestClient | undefined;
    try {
      const p = await makePlayer(g.game, '神经试航');
      await upsertSkill(g.db, p.characterId, 'neural_adaptation', 1, 0, g.game.now());
      c = await TestClient.connect(g.port, p.username, p.password);
      await c.waitFor((f) => f.type === MsgType.Welcome);
      const s = g.game.sessions.get(p.characterId)!;
      const implant = await g.db.tx((q) =>
        createItem(
          q,
          {
            ownerId: p.characterId,
            typeKey: 'implant_qingzhou_basic',
            quantity: 1,
            locationType: 'hangar',
            locationId: s.dockedStationId!,
          },
          'GM',
        ),
      );
      const dose = await g.db.tx((q) =>
        createItem(
          q,
          { ownerId: p.characterId, typeKey: 'attribute_booster', quantity: 1, locationType: 'cargo', locationId: s.shipId! },
          'GM',
        ),
      );
      const installed = await c.request(MsgType.ImplantInstall, { itemId: implant.id });
      expect(installed.type, JSON.stringify(installed.payload)).toBe(MsgType.Ok);
      expect((await c.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      const flight = g.game.universe.locate(s.shipId!)!;
      expect(flight.ship.skillMods).toContainEqual({ attr: 'maxSpeed', op: 'pct', value: 2 });
      const used = await c.request(MsgType.BoosterUse, { itemId: dose.id, kind: 'shield' });
      expect(used.type, JSON.stringify(used.payload)).toBe(MsgType.Ok);
      expect(flight.sys.boosterFactor(p.characterId, 'shieldRegen')).toBeCloseTo(1.1);
      expect((await c.request(MsgType.BoosterQuery)).payload).toMatchObject({
        active: [{ kind: 'shield', expiresAt: expect.any(Number) }],
      });
      expect(await g.db.query('select delta from item_ledger where item_id=$1 and code=$2', [dose.id, 'BOOSTER'])).toEqual([{ delta: -1 }]);
    } finally {
      c?.close();
      await stopGame(g);
    }
  });
});
