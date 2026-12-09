import { expect, it } from 'vitest';
import { MsgType } from '@xj/shared/protocol/messages';
import type { ReactionJobView, ReactionListView, ReactionQuoteView } from '@xj/shared/resource/reactions';
import { auditOf } from '../src/audit/index';
import { openDb } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { pilotedShip } from '../src/db/repos/shipRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { reactionOf } from '../src/reaction/index';
import { skillsOf } from '../src/skills/index';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack } from './helpers';

it('reaction recipe produces once after its deadline and cancellation restores unused materials', async () => {
  const db = await openDb({ kind: 'pglite', dataDir: null });
  let now = Date.UTC(2026, 11, 9, 12);
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, now: () => now, log: () => {} });
  let client: TestClient | undefined;
  try {
    const port = await game.start();
    const player = await makePlayer(game, '反应试验舰长', 'xuanqiong', { skills: 'starter' });
    const charId = player.characterId;
    const stationId = (await pilotedShip(db, charId))!.station_id!;
    await skillsOf(game).service.gmSetLevels(charId, { refining: 4, reactions: 4, complex_reactions: 1, manufacturing: 0 });
    await addBalance(db, 'character', charId, 10_000, 'F10');
    const initialBalance = await balanceOf(db, 'character', charId);
    const recipe = pack.reactions!.recipes.carbon_fiber;
    for (const [typeKey, quantity] of Object.entries(recipe.inputs)) {
      await createItem(db, { typeKey, quantity, ownerId: charId, locationType: 'hangar', locationId: stationId,
        bound: typeKey === 'gas_ink_cloud' }, 'GM', now);
    }
    client = await TestClient.connect(port, player.email, player.password, pack.version);
    await client.waitFor((frame) => frame.type === MsgType.SystemEnter);
    const request = async <T>(message: MsgType, payload?: unknown): Promise<T> => {
      const result = await client!.request(message, payload);
      expect(result.type, JSON.stringify(result.payload)).toBe(MsgType.Ok);
      return result.payload as T;
    };
    const params = { stationId, product: 'carbon_fiber', runs: 1 };
    const list = await request<ReactionListView>(MsgType.ReactionQuery);
    expect(list).toMatchObject({ lines: 1, jobs: [], stations: expect.arrayContaining([{ stationId, name: expect.any(String), kind: 'npc', band: 'high' }]) });
    const quote = await request<ReactionQuoteView>(MsgType.ReactionQuote, params);
    expect(quote).toMatchObject({ materials: recipe.inputs, outputQuantity: 200, timeS: 4320, fee: 900 });
    expect(quote.blocker).toBeUndefined();
    const complex = await client.request(MsgType.ReactionQuote, { ...params, product: 'phase_lattice' });
    expect(complex.payload).toMatchObject({ params: { reason: 'reactionSecurity' } });

    const mineral = async (typeKey: string) => db.query<{ quantity: number; bound: boolean }>(`select quantity,bound from item where
      owner_type='character' and owner_id=$1 and location_type='hangar' and location_id=$2 and type_key=$3`, [charId, stationId, typeKey]);
    const first = await request<ReactionJobView>(MsgType.ReactionStart, params);
    expect(await mineral('gas_ink_cloud')).toEqual([]);
    await request(MsgType.ReactionCancel, { jobId: first.id });
    expect(await mineral('gas_ink_cloud')).toEqual([{ quantity: 100, bound: true }]);

    const second = await request<ReactionJobView>(MsgType.ReactionStart, params);
    const full = await client.request(MsgType.ReactionStart, params);
    expect(full.payload).toMatchObject({ params: { reason: 'lines', lines: 1 } });
    expect(await mineral('carbon_fiber')).toEqual([]);
    expect(await reactionOf(game).completeDue(second.endsAt - 1)).toBe(0);
    now = second.endsAt;
    const completed = await Promise.all([reactionOf(game).completeDue(now), reactionOf(game).completeDue(now)]);
    expect(completed.sort()).toEqual([0, 1]);
    expect(await mineral('carbon_fiber')).toEqual([{ quantity: 200, bound: false }]);
    expect(await balanceOf(db, 'character', charId)).toBe(initialBalance - 2 * quote.fee);
    const final = await request<ReactionListView>(MsgType.ReactionQuery);
    expect(final.jobs.map(({ status }) => status)).toEqual(['delivered', 'cancelled']);
    expect((await auditOf(game).audit.run(now)).alerts).toEqual([]);
  } finally {
    client?.close();
    await game.shutdown();
    await db.close();
  }
});
