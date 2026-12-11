import { expect, it } from 'vitest';
import type { AppearanceView } from '@xj/shared/appearance/types';
import { ARENA_STATION_TYPE, type ArenaReplayView, type ArenaView } from '@xj/shared/arena/types';
import type { LeaderboardEntry, ProfileView } from '@xj/shared/profile/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { arenaOf } from '../src/arena/index';
import { simulateArena, type ArenaContestant } from '../src/arena/simulate';
import { auditOf } from '../src/audit/index';
import { hashPassword } from '../src/auth/passwords';
import { openDb } from '../src/db/db';
import { insertAccount } from '../src/db/repos/accountRepo';
import { pilotedShip, updateShip } from '../src/db/repos/shipRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack } from './helpers';

it('skin purchase and apply, then arena match lifecycle with no resource or wallet effects', async () => {
  const db = await openDb({ kind: 'pglite', dataDir: null });
  let now = Date.now();
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, now: () => now, log: () => {} });
  const clients: TestClient[] = [];
  try {
    const port = await game.start();
    const arena = arenaOf(game);
    const venue = Object.values(map.stations).find((station) => station.stationType === ARENA_STATION_TYPE)!;
    const one = await makePlayer(game, '竞技试飞甲', 'xuanqiong', { skills: 'starter' });
    const two = await makePlayer(game, '竞技试飞乙', 'yaoguang', { skills: 'starter' });
    const oneShip = (await pilotedShip(db, one.characterId))!;
    const twoShip = (await pilotedShip(db, two.characterId))!;
    const address = { system_id: venue.systemId, station_id: venue.id };
    await updateShip(db, oneShip.id, address);
    await updateShip(db, twoShip.id, address);
    await addBalance(db, 'character', one.characterId, 100_000, 'F10');
    const a = await TestClient.connect(port, one.username, one.password);
    clients.push(a);
    const b = await TestClient.connect(port, two.username, two.password);
    clients.push(b);
    for (const client of clients) await client.waitFor((frame) => frame.type === MsgType.SystemEnter);
    async function send<T>(client: TestClient, message: MsgType, payload?: unknown): Promise<T> {
      const result = await client.request(message, payload);
      expect(result.type, JSON.stringify(result.payload)).toBe(MsgType.Ok);
      return result.payload as T;
    }

    const first = await send<AppearanceView>(a, MsgType.AppearanceQuery);
    expect(first.offers).toHaveLength(4);
    expect(first.ships[0]).toMatchObject({ id: oneShip.id, paint: 'xuanqiong' });
    const locked = await a.request(MsgType.SkinApply, { shipId: oneShip.id, paint: 'nomos' });
    expect(locked.payload).toMatchObject({ code: 'NO_PERMISSION', params: { reason: 'paintLocked' } });
    const offer = first.offers.find(({ paint }) => paint === 'nomos')!;
    const bought = await send<{ itemId: number }>(a, MsgType.SkinBuy, { paint: offer.paint });
    expect((await db.query(`select type_key,bound from item where id=$1`, [bought.itemId]))[0]).toMatchObject({ type_key: 'paint_voucher_nomos', bound: false });
    await send(a, MsgType.SkinRedeem, { itemId: bought.itemId, paint: 'nomos' });
    await send(a, MsgType.SkinApply, { shipId: oneShip.id, paint: 'nomos' });
    await send(a, MsgType.PortraitChange, { portrait: 'female-4' });
    const painted = await send<AppearanceView>(a, MsgType.AppearanceQuery);
    expect(painted).toMatchObject({ portrait: 'female-4', paints: ['xuanqiong', 'nomos'], vouchers: [], ships: [expect.objectContaining({ paint: 'nomos' })] });
    expect(await balanceOf(db, 'character', one.characterId)).toBe(100_000 - offer.price - first.portraitChangePrice);
    expect(await pilotedShip(db, one.characterId)).toMatchObject({ id: oneShip.id, shield_hp: oneShip.shield_hp, armor_hp: oneShip.armor_hp, structure_hp: oneShip.structure_hp });

    const economyState = () => db.query(`select owner_id,type_key,quantity,location_type,location_id from item
      where owner_id=any($1::bigint[]) and owner_type='character' order by id`, [[one.characterId, two.characterId]]);
    const assets = await economyState();
    const wallets = await Promise.all([one, two].map(({ characterId }) => balanceOf(db, 'character', characterId)));
    const ships = await Promise.all([one, two].map(({ characterId }) => pilotedShip(db, characterId)));
    const enrollment = { action: 'join', size: 1, fittingId: null };
    expect((await send<ArenaView>(a, MsgType.ArenaQuery)).fittings).toContainEqual({ fittingId: null, shipType: 'qicheng', name: '当前舰船装配' });
    await send(a, MsgType.ArenaQueue, enrollment);
    expect((await send<ArenaView>(a, MsgType.ArenaQuery)).queue).toMatchObject({ size: 1 });
    await send(b, MsgType.ArenaQueue, enrollment);
    const match = (await send<ArenaView>(a, MsgType.ArenaQuery)).current!;
    expect(match.pilots).toHaveLength(2);
    expect(match.winner).toBeNull();
    expect((await a.request(MsgType.ArenaReplay, { matchId: match.id })).type).toBe(MsgType.Error);
    expect(await arena.finishDue(match.endsAt - 1)).toBe(0);
    now = match.endsAt;
    expect((await Promise.all([arena.finishDue(), arena.finishDue()])).sort()).toEqual([0, 1]);
    const finished = await send<ArenaView>(a, MsgType.ArenaQuery);
    expect(finished.current).toBeNull();
    expect(finished.history[0]).toMatchObject({ id: match.id, winner: expect.stringMatching(/a|b|draw/) });
    expect(finished.me.wins + finished.me.losses + finished.me.draws).toBe(1);
    expect(finished.leaders).toHaveLength(2);
    const replay = await send<ArenaReplayView>(b, MsgType.ArenaReplay, { matchId: match.id });
    expect(replay.frames.length).toBeGreaterThan(1);
    expect(replay.frames.flatMap((frame) => frame.hits).length).toBeGreaterThan(0);
    expect(await economyState()).toEqual(assets);
    expect(await Promise.all([one, two].map(({ characterId }) => balanceOf(db, 'character', characterId)))).toEqual(wallets);
    expect(await Promise.all([one, two].map(({ characterId }) => pilotedShip(db, characterId)))).toEqual(ships);
    expect((await auditOf(game).audit.run(now)).alerts).toEqual([]);

    for (const signalId of [1, 2, 3]) {
      await game.events.emit('signalResolved', { charId: one.characterId, signalId, systemId: venue.systemId });
    }
    const look = await send<ProfileView>(b, MsgType.ProfileQuery, { character: '竞技试飞甲' });
    expect(look).toMatchObject({ portrait: 'female-4', own: false, combat: expect.any(Object) });
    expect(look.exploration).toBeUndefined();
    await send(a, MsgType.ProfileSettings, { privacy: { exploration: 'public', combat: 'self' } });
    const publicProfile = await send<ProfileView>(b, MsgType.ProfileQuery, { character: one.characterId });
    expect(publicProfile.exploration?.signals).toBe(3);
    expect(publicProfile.combat).toBeUndefined();
    const leaders = await send<LeaderboardEntry[]>(b, MsgType.LeaderboardQuery, { metric: 'signals', period: 'week' });
    expect(leaders).toContainEqual({ id: one.characterId, name: '竞技试飞甲', value: 3 });
    await send(a, MsgType.ProfileSettings, { privacy: { exploration: 'corp' } });
    const hidden = await send<LeaderboardEntry[]>(b, MsgType.LeaderboardQuery, { metric: 'signals', period: 'all' });
    expect(hidden.some((entry) => entry.id === one.characterId)).toBe(false);

    await db.query(`insert into profile_activity(character_id,kind,source,at) select $1,'signal',n::text,$2 from generate_series(4,100) n`, [one.characterId, now]);
    const earned = await send<ProfileView>(a, MsgType.ProfileQuery);
    expect(earned.achievements?.items.find((item) => item.key === 'surveyor')?.earnedAt).toBe(now);
    await send(a, MsgType.ProfileSettings, { title: '百星测绘员' });
    expect((await send<ProfileView>(a, MsgType.ProfileQuery)).title).toBe('百星测绘员');
    expect((await db.query(`select delta from training_ledger where character_id=$1 and source='achievement'`, [one.characterId]))).toEqual([{ delta: 3000 }]);

    const username = 'portrait-test@test.local';
    const password = 'portrait-test-password';
    await insertAccount(db, { username, passwordHash: await hashPassword(password), status: 'active', role: 'player' });
    const auth = await fetch(`http://localhost:${port}/api/login`, { method: 'POST', body: JSON.stringify({ username, password }) });
    const cookie = auth.headers.get('set-cookie')!.split(';')[0];
    const create = (portrait: string) => fetch(`http://localhost:${port}/api/character`, { method: 'POST', headers: { cookie },
      body: JSON.stringify({ name: '头像试飞员', faction: 'oseria', background: 'wanderer', portrait }) });
    expect((await create('female-7')).status).toBe(400);
    expect((await create('female-5')).ok).toBe(true);
    const who = await fetch(`http://localhost:${port}/api/me`, { headers: { cookie } });
    expect(await who.json()).toMatchObject({ character: { name: '头像试飞员', portrait: 'female-5' } });
  } finally {
    for (const client of clients) client.close();
    await game.shutdown();
    await db.close();
  }
});

it('arena replays ten simulated ships without spawning them in the world', () => {
  const players: ArenaContestant[] = Array.from({ length: 10 }, (_, index) => ({
    characterId: index + 1, name: `测试 ${index + 1}`, side: index < 5 ? 'a' : 'b',
    shipType: 'qicheng', level: 1, mods: [], replica: false, modules: pack.fittings.fit_qicheng.modules,
  }));
  const { frames } = simulateArena(pack, players, 1);
  expect(frames[0].ships).toHaveLength(10);
  expect(frames.at(-1)?.at).toBeGreaterThan(0);
  expect(frames.flatMap((frame) => frame.hits)).not.toHaveLength(0);
});
