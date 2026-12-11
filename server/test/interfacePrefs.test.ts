import { expect, it } from 'vitest';
import { blankLayout, defaultOverview } from '@xj/shared/settings/interface';
import { MsgType } from '@xj/shared/protocol/messages';
import { makePlayer, startGame, stopGame, TestClient } from './gameHelpers';

it('restores a pilot’s layout, automatic scene selection and independent overview after reconnecting', async () => {
  const g = await startGame({ tickMs: 0 });
  let session: TestClient | undefined;
  try {
    const p = await makePlayer(g.game, '星图制图员');
    const connect = async () => {
      const c = await TestClient.connect(g.port, p.username, p.password);
      await c.waitFor((frame) => frame.type === MsgType.Welcome);
      return c;
    };
    session = await connect();
    const layout = blankLayout({ market: true, wallet: true });
    const overview = defaultOverview();
    overview.tabs.push({ id: 'miner', mode: 'custom', name: '近距离矿石', kinds: ['asteroid'], standings: [], classes: [], maxKm: 50 });
    for (const action of [
      { action: 'preset', id: 'trader', name: '交易席', layout },
      { action: 'auto', scene: 'station', id: 'trader' },
      { action: 'apply', id: 'trader' },
      { action: 'overview', overview },
      { action: 'display', scale: 1.2, fade: true },
    ]) {
      expect((await session.request(MsgType.SaveInterface, action)).type).toBe(MsgType.Ok);
    }
    session.close();
    session = await connect();
    const result = await session.request(MsgType.InterfaceQuery);
    expect(result.payload).toMatchObject({
      active: 'trader',
      current: layout,
      auto: { station: 'trader' },
      scale: 1.2,
      fade: true,
      overview,
    });
  } finally {
    session?.close();
    await stopGame(g);
  }
});
