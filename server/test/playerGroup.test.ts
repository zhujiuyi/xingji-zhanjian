import { describe, expect, it } from 'vitest';
import { MsgType } from '@xj/shared/protocol/messages';
import type { FleetGroupView } from '@xj/shared/social/playerGroup';
import type { ChatView } from '@xj/shared/social/chat';
import { makePlayer, startGame, stopGame, TestClient, tickUntil } from './gameHelpers';
import { StarSystem } from '../src/space/starSystem';
import { lifengLayout } from '@xj/shared/world/systemLayout';
import { pack, origin, offset, seededRng } from './helpers';
import { buildSquad } from '@xj/shared/formulas/battle';
import { strongestLinks } from '@xj/shared/formulas/commandLinks';

describe('玩家编队', () => {
  it('uses the strongest local command link and releases the bonus when a ship leaves the combat area', () => {
    const sys = new StarSystem(lifengLayout(), pack, seededRng(8), { playerGroupOf: () => 1 });
    const spawn = (owner: number, modules: string[]) =>
      sys.spawnShip({ shipType: 'qicheng', modules, owner, side: 'player', isPlayerShip: true, pos: origin() });
    const first = spawn(1, ['command_link_offense']);
    const second = spawn(2, ['command_link_offense_adv']);
    const wing = spawn(3, ['rapid_gun_s']);
    const before = wing.fitted.weaponDamageMult.S;
    for (const ship of [first, second]) expect(sys.activateModule(ship.id, ship.modules[0].slot)).toBeNull();
    sys.step(1);
    expect(wing.fitted.weaponDamageMult.S).toBeCloseTo(before * (1 + pack.modules.command_link_offense_adv.params!.weaponDamage / 100));
    wing.pos = offset(600_000);
    sys.step(1);
    expect(wing.fitted.weaponDamageMult.S).toBeCloseTo(before);
    expect(strongestLinks([{ module: pack.modules.command_link_shield, multiplier: 1 }])).toContainEqual({
      attr: 'shieldResistAll',
      op: 'pct',
      value: 5,
    });
    const command = buildSquad(pack, { id: 1, fleetId: 2, ownerId: 1, typeKey: 'haojiao', count: 1 });
    expect(command?.commandBonuses?.weaponDamage).toBeGreaterThanOrEqual(8);
  });

  it('accepts an invitation, broadcasts, chats privately, warps together and transfers command', async () => {
    const g = await startGame({ tickMs: 0 });
    const clients: TestClient[] = [];
    try {
      const a = await makePlayer(g.game, '队首');
      const b = await makePlayer(g.game, '队员');
      for (const p of [a, b]) {
        const c = await TestClient.connect(g.port, p.username, p.password);
        clients.push(c);
        await c.waitFor((f) => f.type === MsgType.Welcome);
      }
      const [leader, wing] = clients;
      const ok = async (c: TestClient, type: MsgType, payload?: unknown) => {
        const f = await c.request(type, payload);
        expect(f.type, JSON.stringify(f.payload)).toBe(MsgType.Ok);
        return f.payload;
      };
      await ok(leader, MsgType.FleetGroupInvite, { name: '队员' });
      const offer = (await ok(wing, MsgType.FleetGroupQuery)) as FleetGroupView;
      const group = ((await ok(wing, MsgType.FleetGroupAction, { action: 'accept', groupId: offer.invites[0].groupId })) as FleetGroupView)
        .group!;
      expect(group.members.map((m) => m.name)).toEqual(['队首', '队员']);
      const channel = { kind: 'group' };
      expect(((await ok(wing, MsgType.ChatQuery, { channel })) as ChatView).members).toHaveLength(2);
      await ok(leader, MsgType.ChatSend, { channel, text: '准备跃迁' });
      await wing.waitFor((f) => f.type === MsgType.ChatMessage);
      expect(((await ok(wing, MsgType.ChatQuery, { channel })) as ChatView).messages).toEqual([]);
      expect(await g.db.query("select id from chat_message where channel_key like 'group:%'")).toEqual([]);
      await ok(leader, MsgType.Undock);
      await ok(wing, MsgType.Undock);
      const locate = (charId: number) => g.game.universe.locate(g.game.sessions.get(charId)!.shipId!)!;
      const first = locate(a.characterId);
      const second = locate(b.characterId);
      const target = [...first.sys.entities.values()].find((e) => e.kind === 'celestial' && e.celestial === 'planet')!;
      await ok(leader, MsgType.FleetGroupAction, { action: 'broadcast', target: target.id });
      expect(((await ok(wing, MsgType.FleetGroupQuery)) as FleetGroupView).broadcast?.target).toBe(target.id);
      await ok(leader, MsgType.FleetGroupAction, { action: 'warp', target: target.id });
      expect(second.ship.cmd.kind).toBe('warp');
      const landing = first.ship.groupWarpLanding!;
      expect(second.ship.groupWarpLanding).toEqual(landing);
      await tickUntil(g.game, () => first.ship.warp != null && second.ship.warp != null, 90);
      expect(second.ship.warp!.to).toEqual(first.ship.warp!.to);
      const next = (await ok(leader, MsgType.FleetGroupAction, { action: 'transfer', charId: b.characterId })) as FleetGroupView;
      expect(next.group?.leaderId).toBe(b.characterId);
      await ok(wing, MsgType.FleetGroupAction, { action: 'disband' });
      expect(((await ok(leader, MsgType.FleetGroupQuery)) as FleetGroupView).group).toBeNull();
    } finally {
      for (const client of clients) client.close();
      await stopGame(g);
    }
  });
});
