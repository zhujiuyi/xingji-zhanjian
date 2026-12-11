import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  ALLIANCE_CREATE_FEE, type AllianceActionRequest, type AllianceQueryResult,
  type TradeAgreementActionRequest, type TradeAgreementQueryResult,
} from '@xj/shared/alliance/types';
import type { TradeResult } from '@xj/shared/econ/types';
import { playerStationIdOf } from '@xj/shared/formulas/structure';
import { playerFactionKey } from '@xj/shared/nation/types';
import type { NotificationUpdatePayload } from '@xj/shared/notify/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { ChatPush, ChatView } from '@xj/shared/social/chat';
import type { ContactsView } from '@xj/shared/social/types';
import { alliancePartyKey, type WarQueryResult } from '@xj/shared/war/types';
import { allianceOf } from '../src/alliance/index';
import { DAY_MS } from '../src/contract/common';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { nationOf } from '../src/nation/index';
import { loyaltyColumn } from '../src/nation/nationServiceRepo';
import { socialOf } from '../src/social/index';
import { strategicOf } from '../src/strategic/index';
import { structuresOf } from '../src/structure/index';
import { gmRankSet } from '../src/tools/gmTerritory';
import { warOf } from '../src/war/index';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { baronCorp, type BaronCorp } from './territoryHelpers';
import { deployFactionCore, foundNation } from './warHelpers';

const TYPE = 'fixture_trade_alliance';
const testPack = {
  ...pack,
  items: { ...pack.items, [TYPE]: { ...pack.items.grey_iron, key: TYPE, npcTrade: 'none' as const } },
  names: { ...pack.names, [TYPE]: '协定验收矿物' },
};

let db: Db;
let game: GameServer;
let port: number;
let clock: number;
const sockets: TestClient[] = [];
const advance = (ms: number) => { clock += ms; };

beforeEach(async () => {
  clock = Date.UTC(2026, 11, 26, 14);
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, map, pack: testPack, db, rng: seededRng(66), now: () => clock, tickMs: 0, log: () => {} });
  port = await game.start();
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await game?.shutdown();
  await db?.close();
});

async function connect(user: Pick<BaronCorp, 'username' | 'password'>): Promise<TestClient> {
  const client = await TestClient.connect(port, user.username, user.password, testPack.version);
  sockets.push(client);
  return client;
}

async function ok<T>(client: TestClient, type: MsgType, payload?: unknown): Promise<T> {
  const frame = await client.request(type, payload);
  expect(frame.type, JSON.stringify(frame.payload)).toBe(MsgType.Ok);
  return frame.payload as T;
}

async function blocked(client: TestClient, type: MsgType, payload: unknown, code: string): Promise<void> {
  const frame = await client.request(type, payload);
  expect(frame.type).toBe(MsgType.Error);
  expect(frame.payload).toMatchObject({ code });
}

const allianceAction = (socket: TestClient, p: AllianceActionRequest) => ok<AllianceQueryResult>(socket, MsgType.AllianceAction, p);
const allianceQuery = (socket: TestClient) => ok<AllianceQueryResult>(socket, MsgType.AllianceQuery);
const treaty = (socket: TestClient, p: TradeAgreementActionRequest) => ok<TradeAgreementQueryResult>(socket, MsgType.TradeAgreementAction, p);

async function form(socket: TestClient, name: string, ticker: string): Promise<number> {
  await ok(socket, MsgType.CorpWalletTransfer, { kind: 'deposit', division: 1, amount: ALLIANCE_CREATE_FEE + 3000 });
  const view = await allianceAction(socket, { action: 'create', name, ticker });
  expect(view.alliance).toMatchObject({ name, ticker, permission: 'leader', memberCount: 1 });
  return view.alliance!.id;
}

async function enroll(governor: TestClient, candidate: TestClient, corpId: number, allianceId: number): Promise<void> {
  expect((await allianceAction(candidate, { action: 'apply', allianceId })).applications).toHaveLength(1);
  await allianceAction(governor, { action: 'decide', corpId, accept: true });
  expect((await allianceQuery(candidate)).alliance).toMatchObject({ id: allianceId, permission: 'councillor' });
}

it('alliance founding', async () => {
  const lead = await baronCorp(game);
  const peer = await baronCorp(game, { rank: 2 });
  const foreign = await baronCorp(game, { faction: 'oseria' });
  const [l, p, x] = await Promise.all([connect(lead), connect(peer), connect(foreign)]);
  await blocked(l, MsgType.AllianceAction, { action: 'create', name: '星帆公约', ticker: 'XSFC' }, 'NOT_ENOUGH_MONEY');
  await blocked(p, MsgType.AllianceAction, { action: 'create', name: '霄汉联盟', ticker: 'XHL' }, 'NO_PERMISSION');
  expect(await db.query('select id from corp_alliance')).toHaveLength(0);

  const id = await form(l, '星帆公约', 'XSFC');
  expect(await balanceOf(db, 'corp', lead.corpId)).toBe(3000);
  expect(await db.query('select amount, code from wallet_ledger where ref_type = $1 and ref_id = $2', ['allianceCreate', id]))
    .toEqual([{ amount: -ALLIANCE_CREATE_FEE, code: 'S15' }]);
  const applicant = await makePlayer(game, '保留名测试员');
  await gmRankSet(game, applicant.characterId, 2);
  await addBalance(db, 'character', applicant.characterId, 1_000_000, 'F10');
  const other = await connect(applicant);
  await blocked(other, MsgType.CorpCreate, { name: '星帆公约', ticker: 'OTH' }, 'INVALID_INPUT');
  await blocked(x, MsgType.AllianceAction, { action: 'apply', allianceId: id }, 'ILLEGAL_TARGET');
  await blocked(l, MsgType.AllianceAction, { action: 'decide', corpId: peer.corpId, accept: true }, 'INVALID_INPUT');
  await enroll(l, p, peer.corpId, id);
  await blocked(p, MsgType.AllianceAction, { action: 'dissolve' }, 'NO_PERMISSION');
  await blocked(p, MsgType.AllianceAction, { action: 'withdraw', amount: 1000 }, 'NO_PERMISSION');
  expect((await allianceAction(l, { action: 'deposit', amount: 1000 })).alliance?.treasury).toBe(1000);
  await allianceAction(l, { action: 'setTax', basisPoints: 1000 });
  expect(await db.tx((q) => game.incomeTax!(q, peer.leader, 1000))).toBe(100);
  expect(await balanceOf(db, 'alliance', id)).toBe(1010);
  expect(await balanceOf(db, 'corp', peer.corpId)).toBe(90);

  expect(await allianceOf(game).alliance.allianceMemberIds(db, id)).toEqual([lead.leader, peer.leader]);
  expect(await allianceOf(game).alliance.allianceIdOf(db, foreign.leader)).toBeNull();
  const channel = { kind: 'alliance' } as const;
  const room = await ok<ChatView>(p, MsgType.ChatQuery, { channel });
  expect(room.room.key).toBe(`alliance:${id}`);
  expect(room.members.map((c) => c.charId).sort((a, b) => a - b)).toEqual([lead.leader, peer.leader]);
  await blocked(x, MsgType.ChatQuery, { channel }, 'NO_PERMISSION');
  const incoming = p.waitNext((f) => f.type === MsgType.ChatMessage && (f.payload as ChatPush).room.key === room.room.key);
  await ok(l, MsgType.ChatSend, { channel, text: '准备集结' });
  expect((await incoming).payload).toMatchObject({ message: { sender: { charId: lead.leader }, text: '准备集结' } });
  const sent = await ok<{ id: number }>(l, MsgType.MailSend, { recipients: { kind: 'alliance' }, subject: '联盟集结', body: '请核对出发地点' });
  await p.waitFor((f) => f.type === MsgType.MailArrived && (f.payload as { id: number }).id === sent.id);
  const inbox = await ok<{ items: Array<{ id: number; subject: string }> }>(p, MsgType.MailQuery, { folder: 'inbox' });
  expect(inbox.items).toContainEqual(expect.objectContaining({ id: sent.id, subject: '联盟集结' }));
  const delegate = await ok<{ granteeId: number }>(l, MsgType.DelegationGrant, { granteeName: (await game.characterOf(peer.leader)).name, preset: 'observer' });
  expect(delegate.granteeId).toBe(peer.leader);
  expect((await allianceAction(p, { action: 'leave' })).alliance?.members.find(({ corpId }) => corpId === peer.corpId)?.exitAt).toBe(clock + DAY_MS);
  advance(DAY_MS - 1);
  expect((await allianceQuery(p)).alliance?.id).toBe(id);
  advance(1);
  expect((await allianceQuery(p)).alliance).toBeNull();
  await blocked(p, MsgType.ChatQuery, { channel }, 'NO_PERMISSION');
  await blocked(p, MsgType.ChatSend, { channel, text: '我已退出' }, 'NO_PERMISSION');
  await allianceOf(game).alliance.tick();
  expect((await allianceQuery(l)).alliance).toBeNull();
  expect(await balanceOf(db, 'alliance', id)).toBe(0);
  expect(await balanceOf(db, 'corp', lead.corpId)).toBe(3010);
});

it('alliance collective independence', async () => {
  const main = await deployFactionCore(game);
  const [withMain, behind, expired] = await Promise.all([baronCorp(game, { pool: 1800 }), baronCorp(game), baronCorp(game)]);
  const [leader, follower, stayer, quiet] = await Promise.all([connect(main.corp), connect(withMain), connect(behind), connect(expired)]);
  const allianceId = await form(leader, '逐星联盟', 'STAR');
  await enroll(leader, follower, withMain.corpId, allianceId);
  await enroll(leader, stayer, behind.corpId, allianceId);
  await enroll(leader, quiet, expired.corpId, allianceId);
  await blocked(follower, MsgType.AllianceAction, { action: 'requestCollective', enabled: true }, 'NO_PERMISSION');
  expect((await allianceAction(leader, { action: 'requestCollective', enabled: true })).alliance?.collectiveRequested).toBe(true);
  await blocked(follower, MsgType.AllianceAction, { action: 'chooseCollective', decision: 'follow' }, 'ILLEGAL_TARGET');
  advance(main.endsAt - clock + 1);
  await structuresOf(game).settleDue(clock);
  await nationOf(game).service.idle();
  const window = (await allianceQuery(follower)).alliance?.collective;
  expect(window).toMatchObject({ endsAt: clock + DAY_MS });
  const factionId = window!.factionId;
  expect(window!.decisions).toHaveLength(3);
  expect((await allianceAction(follower, { action: 'chooseCollective', decision: 'follow' })).alliance).toBeNull();
  expect((await allianceAction(stayer, { action: 'chooseCollective', decision: 'stay' })).alliance).toBeNull();
  expect(await db.query('select corp_id, role from nation_corp where faction_id = $1 order by corp_id', [factionId]))
    .toEqual([{ corp_id: main.corp.corpId, role: 'main' }, { corp_id: withMain.corpId, role: 'vassal' }]);
  expect(await loyaltyColumn(db, withMain.leader)).toBe(playerFactionKey(factionId));
  expect(await loyaltyColumn(db, behind.leader)).toBe(main.corp.faction);
  expect((await allianceQuery(quiet)).alliance?.collective?.decisions.find((c) => c.corpId === withMain.corpId)?.decision).toBe('follow');
  advance(DAY_MS);
  await blocked(quiet, MsgType.AllianceAction, { action: 'chooseCollective', decision: 'follow' }, 'NO_PERMISSION');
  await allianceOf(game).alliance.tick();
  expect(await loyaltyColumn(db, expired.leader)).toBe(main.corp.faction);
  expect(await db.query('select status from corp_alliance where id = $1', [allianceId])).toEqual([{ status: 'dissolved' }]);
  expect(await db.query('select decision from corp_alliance_choice where alliance_id = $1 and corp_id = $2', [allianceId, expired.corpId]))
    .toEqual([{ decision: 'stay' }]);
});

it('trade treaty tariffs', async () => {
  const visitor = await foundNation(game, advance);
  const host = await foundNation(game, advance);
  const stationId = playerStationIdOf(host.core);
  const structures = structuresOf(game);
  const [ship] = await db.query<{ id: number }>('select id from ship where pilot_character_id = $1', [host.corp.leader]);
  const fuel = await createItem(db, { typeKey: game.pack.structure.fuelItem, ownerId: host.corp.leader,
    quantity: 2000, locationType: 'cargo', locationId: ship.id }, 'GM');
  expect(await structures.fuel(host.corp.leader, { structureId: host.core, itemId: fuel.id, quantity: 2000 })).toMatchObject({ structure: { state: 'online' } });
  const st = game.map.stations[stationId];
  for (const charId of [visitor.corp.leader, host.corp.leader]) {
    await db.query(`update ship set station_id = $1, system_id = $2, space_state = 'docked' where pilot_character_id = $3`, [stationId, st.systemId, charId]);
  }
  const [v, h] = await Promise.all([connect(visitor.corp), connect(host.corp)]);
  await ok(h, MsgType.StructureManage, { structureId: host.core, settings: { dockAccess: 'faction' } });
  expect(structures.canDockSync(visitor.corp.leader, stationId, visitor.key)).toBe(false);
  await blocked(v, MsgType.TradeAgreementAction, { action: 'propose', targetFactionId: host.id, tariffBasisPoints: 501, transit: true }, 'INVALID_INPUT');
  const proposal = (await treaty(v, { action: 'propose', targetFactionId: host.id, tariffBasisPoints: 300, transit: true })).agreements[0];
  expect(proposal.status).toBe('pending');
  await blocked(v, MsgType.TradeAgreementAction, { action: 'respond', agreementId: proposal.id, accept: true }, 'NO_PERMISSION');
  expect(structures.canDockSync(visitor.corp.leader, stationId, visitor.key)).toBe(false);

  const transact = async () => {
    const item = await createItem(db, { typeKey: TYPE, ownerId: visitor.corp.leader, quantity: 1, locationType: 'hangar', locationId: stationId }, 'GM');
    await ok(h, MsgType.PlaceOrder, { stationId, isBuy: true, typeKey: TYPE, price: 1_000_000, quantity: 1, durationDays: 7 });
    return ok<TradeResult>(v, MsgType.InstantTrade, { stationId, isBuy: false, typeKey: TYPE, limitPrice: 1_000_000, quantity: 1, itemId: item.id });
  };
  const before = await transact();
  expect(before.filled).toBe(1);
  expect(before.fees.tariff).toBeUndefined();
  const start = await balanceOf(db, 'playerFaction', host.id);

  expect((await treaty(h, { action: 'respond', agreementId: proposal.id, accept: true })).agreements[0].status).toBe('active');
  expect(structures.canDockSync(visitor.corp.leader, stationId, visitor.key)).toBe(true);
  expect(structures.canDockSync(visitor.corp.leader, stationId, 'oseria')).toBe(false);
  const after = await transact();
  expect(after.fees).toEqual({ tax: before.fees.tax + 300, broker: 0, tariff: 300 });
  expect(await balanceOf(db, 'playerFaction', host.id)).toBe(start + 300);
  expect(await db.query("select wallet_key, code, amount from wallet_ledger where ref_type = 'tradeTariff' order by amount"))
    .toEqual([{ wallet_key: `character:${visitor.corp.leader}:1`, code: 'T', amount: -300 },
      { wallet_key: `playerFaction:${host.id}:1`, code: 'T', amount: 300 }]);

  await addBalance(db, 'playerFaction', host.id, 3_000_000, 'F10', undefined, clock);
  const war = await ok<{ startsAt: number }>(h, MsgType.DiplomacyAction, { action: 'declareWar', target: visitor.key });
  advance(war.startsAt - clock);
  expect(structures.canDockSync(visitor.corp.leader, stationId, visitor.key)).toBe(false);
  expect((await transact()).fees.tariff).toBeUndefined();
  const signed = await ok<TradeAgreementQueryResult>(v, MsgType.TradeAgreementQuery);
  expect(signed.agreements[0]).toMatchObject({ status: 'active', suspended: true });
  expect((await treaty(h, { action: 'terminate', agreementId: proposal.id })).agreements[0].status).toBe('terminated');
});

it('alliance standing uses leader permission and personal to corporate to alliance precedence', async () => {
  const [lead, peer, foreign] = await Promise.all([baronCorp(game), baronCorp(game), baronCorp(game, { faction: 'oseria' })]);
  const [l, p, x] = await Promise.all([connect(lead), connect(peer), connect(foreign)]);
  const id = await form(l, '星鉴联盟', 'XJST');
  await enroll(l, p, peer.corpId, id);
  const mark = { owner: 'alliance', targetType: 'corp', targetId: foreign.corpId, tag: 'hostile' };
  await blocked(p, MsgType.ContactEdit, mark, 'NO_PERMISSION');
  await blocked(x, MsgType.ContactEdit, mark, 'NO_PERMISSION');
  await ok(l, MsgType.ContactEdit, mark);
  expect((await ok<ContactsView>(p, MsgType.ContactsQuery)).alliance).toMatchObject({
    name: '星鉴联盟', canEdit: false, tags: [{ targetType: 'corp', targetId: foreign.corpId, tag: 'hostile' }],
  });
  expect((await ok<ContactsView>(x, MsgType.ContactsQuery)).alliance).toBeUndefined();
  const tag = () => socialOf(game).tagOf(db, peer.leader, foreign.leader);
  expect(await tag()).toBe('hostile');
  const corpMark = { owner: 'corp', targetType: 'character', targetId: foreign.leader, tag: 'friendly' };
  await ok(p, MsgType.ContactEdit, corpMark);
  expect(await tag()).toBe('friendly');
  const personal = { ...mark, owner: 'self', tag: 'neutral' };
  await ok(p, MsgType.ContactEdit, personal);
  expect(await tag()).toBe('neutral');
  await ok(p, MsgType.ContactEdit, { ...personal, remove: true });
  expect(await tag()).toBe('friendly');
  await ok(p, MsgType.ContactEdit, { ...corpMark, remove: true });
  expect(await tag()).toBe('hostile');
  expect(await ok(x, MsgType.ContactSearch, { name: '星鉴' })).toMatchObject({ results: [{ targetType: 'alliance', targetId: id, name: '星鉴联盟' }] });
});

it('alliance war charges once and follows current membership in combat and notifications', async () => {
  const [lead, peer, enemy, enemyPeer] = await Promise.all([
    baronCorp(game), baronCorp(game), baronCorp(game, { faction: 'oseria' }), baronCorp(game, { faction: 'oseria' }),
  ]);
  const [l, p, x, y] = await Promise.all([connect(lead), connect(peer), connect(enemy), connect(enemyPeer)]);
  const attacker = await form(l, '星锋同盟', 'XFW');
  const defender = await form(x, '边航公约', 'BHG');
  await enroll(l, p, peer.corpId, attacker);
  await enroll(x, y, enemyPeer.corpId, defender);

  const rules = game.pack.war.declare.corp;
  await ok(l, MsgType.CorpWalletTransfer, { kind: 'deposit', division: 1, amount: rules.fee });
  await allianceAction(l, { action: 'deposit', amount: rules.fee });
  const declare = { action: 'declare', targetType: 'alliance', targetId: defender };
  await blocked(p, MsgType.AllianceWarAction, declare, 'NO_PERMISSION');
  await blocked(l, MsgType.AllianceWarAction, { action: 'declare', targetType: 'corp', targetId: peer.corpId }, 'ILLEGAL_TARGET');
  const nextWarNote = (client: TestClient, title: string) => client.waitNext((frame) => frame.type === MsgType.NotificationUpdate &&
    !!(frame.payload as NotificationUpdatePayload).added?.some((note) => note.title === title));
  const proposed = nextWarNote(y, '联盟宣战');
  const war = await ok<{ warId: number; startsAt: number; expiresAt: number }>(l, MsgType.AllianceWarAction, declare);
  await proposed;
  expect(war).toMatchObject({ startsAt: clock + rules.prepareS * 1000, expiresAt: clock + rules.prepareS * 1000 + rules.durationDays * DAY_MS });
  await blocked(l, MsgType.AllianceWarAction, declare, 'ALREADY_TAKEN');
  expect(await balanceOf(db, 'alliance', attacker)).toBe(0);
  expect(await db.query("select wallet_key, amount from wallet_ledger where ref_type = 'war' and ref_id = $1 and code = 'S15'", [war.warId]))
    .toEqual([{ wallet_key: `alliance:${attacker}:1`, amount: -rules.fee }]);
  const wsWars = async (client: TestClient) => (await ok<WarQueryResult>(client, MsgType.WarQuery)).wars;
  expect((await wsWars(y)).find((entry) => entry.id === war.warId)).toMatchObject({ attacker: alliancePartyKey(attacker), status: 'preparing' });

  const model = warOf(game);
  const pair = async (left: number, right: number) => {
    const parties = await model.partiesOfCharacters(db, [left, right]);
    return model.isHostileParties(parties.get(left)!, parties.get(right)!);
  };
  expect(await pair(peer.leader, enemyPeer.leader)).toBe(false);
  const opened = nextWarNote(p, '宣战生效');
  advance(war.startsAt - clock);
  await model.scan(clock);
  await opened;
  expect(await pair(peer.leader, enemyPeer.leader)).toBe(true);
  const strategic = strategicOf(game).polity;
  const system = Object.values(map.systems).find((s) => s.band === 'low' && !s.isNewbie)!;
  await strategic.refresh([]);
  expect(strategic.atWar(peer.leader, enemyPeer.leader, system.id)).toBe(true);

  await allianceAction(p, { action: 'leave' });
  advance(DAY_MS - 1);
  expect(await pair(peer.leader, enemyPeer.leader)).toBe(true);
  advance(1);
  expect(await pair(peer.leader, enemyPeer.leader)).toBe(false);
  expect(await pair(lead.leader, enemyPeer.leader)).toBe(true);
  await strategic.refresh([]);
  expect(strategic.atWar(peer.leader, enemyPeer.leader, system.id)).toBe(false);
  expect((await wsWars(p)).some((entry) => entry.id === war.warId)).toBe(false);
  await allianceOf(game).alliance.tick();
  expect((await wsWars(y)).find((entry) => entry.id === war.warId)).toMatchObject({ status: 'ended' });
});

it('alliance cannot declare war on a disbanding corp', async () => {
  const [lead, target] = await Promise.all([baronCorp(game), baronCorp(game, { faction: 'oseria' })]);
  const l = await connect(lead);
  const attacker = await form(l, '止戈同盟', 'ZGT');
  const fee = game.pack.war.declare.corp.fee;
  await ok(l, MsgType.CorpWalletTransfer, { kind: 'deposit', division: 1, amount: fee });
  await allianceAction(l, { action: 'deposit', amount: fee });
  // 目标军团已进入解散倒计时
  await db.query('update corp set disband_at=$2 where id=$1', [target.corpId, clock + DAY_MS]);
  await blocked(l, MsgType.AllianceWarAction, { action: 'declare', targetType: 'corp', targetId: target.corpId }, 'ILLEGAL_TARGET');
  expect(await balanceOf(db, 'alliance', attacker)).toBe(fee);
});
