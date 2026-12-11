import { expect, it } from 'vitest';
import { MsgType } from '@xj/shared/protocol/messages';
import { makePlayer, startGame, stopGame, TestClient } from './gameHelpers';

it('issues a character key, reads public data, publishes a delayed loss and revokes access', async () => {
  const g = await startGame({ tickMs: 0 });
  let c: TestClient | undefined;
  try {
    const p = await makePlayer(g.game, '开放数据试航');
    c = await TestClient.connect(g.port, p.username, p.password);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    const issued = await c.request(MsgType.PublicDataAction, { action: 'issue' });
    expect(issued.type).toBe(MsgType.Ok);
    const { key } = issued.payload as { key: string };
    const read = (path: string) =>
      fetch(`http://127.0.0.1:${g.port}/api/public/v1/${path}`, { headers: { Authorization: 'Bearer ' + key } });
    const map = await (await read('map')).json();
    expect(map.systems.length).toBeGreaterThan(0);
    const config = await (await read('config')).json();
    const item = Object.keys(config.ships)[0];
    expect(config.recipes).toBeDefined();
    expect(await (await read(`market/daily?region=${map.regions[0].id}&item=${item}`)).json()).toMatchObject({ days: [] });
    expect(await (await read('profiles/' + p.characterId)).json()).toMatchObject({ name: '开放数据试航' });
    const at = g.game.now() - 3_700_000;
    const id = 998877;
    await g.db.query('insert into player_ship_loss(ship_id,owner_id,type_key,system_id,destroyed_at) values ($1,$2,$3,$4,$5)', [
      id,
      p.characterId,
      item,
      map.systems[0].id,
      at,
    ]);
    await c.request(MsgType.PublicDataAction, { action: 'share', ship: id, enabled: true });
    expect(await (await read('kills')).json()).toMatchObject({ reports: [{ id, hull: item, at }] });
    await c.request(MsgType.PublicDataAction, { action: 'revoke' });
    expect((await read('map')).status).toBe(401);
  } finally {
    c?.close();
    await stopGame(g);
  }
});
