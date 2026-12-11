import { describe, expect, it } from 'vitest';
import { splitThreatBounty, threatRewardMultiplier } from '@xj/shared/formulas/threat';
import { MsgType } from '@xj/shared/protocol/messages';
import type { ThreatQueryResult } from '@xj/shared/pve/types';
import { balanceOf } from '../src/db/repos/walletRepo';
import { dealDamage } from '../src/space/combat';
import { isShip } from '../src/space/entity';
import { threatOf } from '../src/threat/index';
import { makePlayer, startGame, stopGame, TestClient } from './gameHelpers';

describe('原住威胁奖励', () => {
  it('splits the full regional bounty across damage and repairs, including hired ships', () => {
    const contributions = [{ charId: 10, damage: 50 }, { charId: 10, damage: 25 }, { charId: 20, damage: 0, repair: 25 }];
    expect(splitThreatBounty(601, threatRewardMultiplier('low'), contributions)).toEqual([{ charId: 10, amount: 541 }, { charId: 20, amount: 180 }]);
    expect(threatRewardMultiplier('null')).toBe(1.5);
    expect(threatRewardMultiplier('null', true)).toBe(1.8);
  });

  it('pays the defeated guardian bounty once and recovers its guaranteed relic into the attacking ship', async () => {
    const g = await startGame({ tickMs: 0 });
    let client: TestClient | undefined;
    try {
      const p = await makePlayer(g.game, '遗迹猎手');
      client = await TestClient.connect(g.port, p.username, p.password);
      await client.waitFor((f) => f.type === MsgType.Welcome);
      expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      const { ship, sys } = g.game.universe.locate(g.game.sessions.get(p.characterId)!.shipId!)!;
      const key = 'npc_keeper_ruin_guardian';
      const [id] = sys.threats.spawn(sys, key, 1, ship.pos, { siteId: null, tier: 4, home: ship.pos });
      const boss = sys.get(id);
      if (!isShip(boss)) throw new Error('遗迹守护者未作为舰船生成');
      boss.pos = { ...ship.pos };
      const before = await balanceOf(g.db, 'character', p.characterId);
      dealDamage(sys, ship, ship.id, boss, { kin: 1e10, therm: 0, exp: 0, cor: 0 }, new Set());
      const kill = sys.kills.find((k) => k.shipId === id)!;
      await g.game.tick();
      await threatOf(g.game).settle(sys.layout.systemId, [kill]);
      expect(await balanceOf(g.db, 'character', p.characterId)).toBe(before + g.game.pack.npcs[key].bounty);
      const query = await client.request(MsgType.ThreatQuery);
      expect(query.type).toBe(MsgType.Ok);
      const drops = (query.payload as ThreatQueryResult).spoils!;
      const relic = drops.find((d) => d.typeKey === 'relic_intact')!;
      expect(relic).toMatchObject({ quantity: 1, entityId: expect.any(Number) });
      expect((await client.request(MsgType.ThreatLootClaim, { id: relic.id })).type).toBe(MsgType.Ok);
      const found = await g.db.query(`select i.quantity,l.code from item i join item_ledger l on l.item_id=i.id
        where i.location_type='cargo' and i.location_id=$1 and i.type_key='relic_intact' and l.code='NPC_LOOT'`, [ship.id]);
      expect(found).toEqual([{ quantity: 1, code: 'NPC_LOOT' }]);
      const [receipt] = await g.db.query<{ n: number }>('select count(*)::int as n from threat_kill where entity_id=$1', [id]);
      expect(receipt.n).toBe(1);
    } finally {
      client?.close();
      await stopGame(g);
    }
  });
});
