import { expect, it } from 'vitest';
import { MsgType } from '@xj/shared/protocol/messages';
import { makePlayer, startGame, stopGame, TestClient, tickN } from './gameHelpers';

it('lets the pilot cancel a scuttle and resolves a confirmed countdown through the normal loss pipeline', async () => {
  const g = await startGame({ tickMs: 0 });
  let c: TestClient | undefined;
  try {
    const p = await makePlayer(g.game, '自毁试航员');
    c = await TestClient.connect(g.port, p.username, p.password);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    await c.request(MsgType.Undock);
    const pilot = g.game.sessions.get(p.characterId)!,
      id = pilot.shipId!;
    const { ship, sys } = g.game.universe.locate(id)!;
    expect((await c.request(MsgType.SelfDestruct, { action: 'arm', confirmed: true })).type).toBe(MsgType.Ok);
    expect(ship.selfDestructAt! - sys.time).toBeCloseTo(60, 0);
    await c.request(MsgType.SelfDestruct, { action: 'cancel' });
    expect(ship.selfDestructAt).toBeUndefined();
    await c.request(MsgType.SelfDestruct, { action: 'arm', confirmed: true });
    await tickN(g.game, 61);
    expect(await g.db.query('select ship_id from player_ship_loss where ship_id=$1', [id])).toEqual([{ ship_id: id }]);
  } finally {
    c?.close();
    await stopGame(g);
  }
});
