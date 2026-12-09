import { afterEach, describe, expect, it } from 'vitest';
import { MsgType } from '@xj/shared/protocol/messages';
import { FACTIONS } from '@xj/shared/config/types';
import { isNpcFactionKey, isPlayerFactionKey, NATION_POSTS, parsePolityKey, playerFactionIdOf, playerFactionKey } from '@xj/shared/nation/types';
import { corpIdOfParty, corpPartyKey, DIPLOMACY_STATES, partyPair } from '@xj/shared/war/types';
import { NOTIFY_CHANNELS, NOTIFY_EVENT_TYPES } from '@xj/shared/notify/types';
import { decodeFleetOwner, encodeFleetOwner, NPC_FLEET_OWNER_BASE } from '@xj/shared/military/types';
import type { Db } from '../src/db/db';
import type { GameServer } from '../src/game';
import { ITEM_CODES_M1, ITEM_CODES_M2, ITEM_CODES_M4, ITEM_CODES_M5, ITEM_CODES_M6, TRANSFER_REF_TYPES, WALLET_CODES } from '../src/economy/ledgerCodes';
import { insertFleet } from '../src/military/fleetRepo';
import { M6_GM_MODULES, m6GmModuleOf, runM6Gm, type M6GmModule } from '../src/tools/gmM6';
import { makePlayer, startGame, stopGame, TestClient } from './gameHelpers';

let g: { game: GameServer; port: number; db: Db } | null = null;
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  if (g) await stopGame(g);
  g = null;
});

const M6_TABLES = [
  'player_faction',
  'player_faction_post',
  'force_quota',
  'fleet_loan',
  'diplomacy',
  'war',
  'war_event',
  'treaty',
  'capture_progress',
  'planet_defense',
  'planet_garrison',
  'npc_faction_state',
  'strength_snapshot',
  'notification',
  'notification_setting',
  'push_subscription',
  'notify_outbox',
];

describe('M6 骨架', () => {
  it('m6 message numbers stay in their ranges and are unique', () => {
    const vals = Object.values(MsgType).filter((v): v is number => typeof v === 'number');
    expect(new Set(vals).size).toBe(vals.length);
    const inRange = (lo: number, hi: number, keys: (keyof typeof MsgType)[]) =>
      keys.every((k) => typeof MsgType[k] === 'number' && (MsgType[k] as number) >= lo && (MsgType[k] as number) <= hi);
    // 479：M5 预留的征召响应
    expect(MsgType.ConscriptionRespond).toBe(479);
    const groups: [number, number, (keyof typeof MsgType)[]][] = [
      [500, 509, ['NationQuery', 'NationFoundPreview', 'PlayerFactionAction', 'NationMembership', 'NationTreasury', 'NationWarehouse', 'ForceQuotaApply', 'FleetLoan']],
      [510, 519, ['DiplomacyQuery', 'DiplomacyAction', 'WarQuery', 'AmnestyRespond', 'CorpWarAction']],
      [520, 529, ['SiegeQuery', 'CaptureDeviceDeploy', 'SupplySettings', 'CaptiveAction', 'ShipyardRecruit', 'ConscriptionQuery', 'PlanetShieldToggle']],
      [530, 539, ['TaskBoardQuery', 'TaskBoardJoin', 'PriceIndexQuery', 'ProcurementQuery']],
      [540, 549, ['NotificationQuery', 'NotificationMark', 'NotificationSettings', 'PushSubscribe', 'PushUnsubscribe', 'NotificationTest', 'OfflineSummaryQuery']],
    ];
    for (const [lo, hi, keys] of groups) {
      expect(inRange(lo, hi, keys)).toBe(true);
      // 每段只有计划列出的这些编号
      expect(vals.filter((v) => v >= lo && v <= hi).length).toBe(keys.length);
    }
    expect(MsgType.ConscriptionQuery).toBe(525);
    // 新推送：250～253；横幅仍是 Notify 206
    expect([MsgType.NationUpdate, MsgType.WarUpdate, MsgType.SiegeUpdate, MsgType.NotificationUpdate]).toEqual([250, 251, 252, 253]);
    expect(vals.filter((v) => v >= 243 && v <= 259).sort((a, b) => a - b)).toEqual([250, 251, 252, 253]);
    expect(MsgType.Notify).toBe(206);

    // 势力键（工程决定 2）
    expect(playerFactionKey(12)).toBe('pf:12');
    expect(playerFactionIdOf('pf:12')).toBe(12);
    expect(playerFactionIdOf('xuanqiong')).toBeNull();
    expect(isPlayerFactionKey('pf:0')).toBe(false);
    for (const f of FACTIONS) expect(isNpcFactionKey(f) && parsePolityKey(f) === f).toBe(true);
    expect(parsePolityKey('pf:3')).toBe('pf:3');
    expect(parsePolityKey('wanxiang')).toBeNull();
    expect(partyPair('pf:2', 'nomos')).toEqual(['nomos', 'pf:2']);
    expect(corpIdOfParty(corpPartyKey(7))).toBe(7);

    // 共享常量
    expect(NATION_POSTS).toHaveLength(5);
    expect(DIPLOMACY_STATES).toEqual(['neutral', 'preparing', 'war', 'truce', 'alliance', 'vassal']);
    expect(new Set(NOTIFY_EVENT_TYPES).size).toBe(NOTIFY_EVENT_TYPES.length);
    expect([...NOTIFY_CHANNELS]).toEqual(['inApp', 'email', 'push']);

    // 舰队所有者编码：角色为正、势力为负且互不相同，解码还原
    const owners = [
      encodeFleetOwner({ type: 'character', id: 5 }),
      encodeFleetOwner({ type: 'playerFaction', id: 5 }),
      ...FACTIONS.map((f) => encodeFleetOwner({ type: 'npcFaction', faction: f })),
    ];
    expect(owners[0]).toEqual({ ownerType: 'character', ownerId: 5 });
    expect(owners[1]).toEqual({ ownerType: 'playerFaction', ownerId: -5 });
    expect(owners.slice(1).every((o) => o.ownerId < 0)).toBe(true);
    expect(new Set(owners.map((o) => o.ownerId)).size).toBe(owners.length);
    expect(decodeFleetOwner('npcFaction', -(NPC_FLEET_OWNER_BASE + 3))).toEqual({ type: 'npcFaction', faction: 'nomos' });
    expect(decodeFleetOwner('playerFaction', -5)).toEqual({ type: 'playerFaction', id: 5 });
    expect(decodeFleetOwner('character', -5)).toBeNull();

    // 记账代码（工程决定 22；《经济与产业设计》9.1、9.2）
    for (const c of ['F08', 'S09', 'S11', 'S14', 'S16']) expect(WALLET_CODES).toContain(c);
    expect(new Set(WALLET_CODES).size).toBe(WALLET_CODES.length);
    for (const t of ['treasury', 'vassalTax', 'vassalFaction', 'reparation', 'ransom']) expect(TRANSFER_REF_TYPES).toContain(t);
    expect(new Set(TRANSFER_REF_TYPES).size).toBe(TRANSFER_REF_TYPES.length);
    expect([...ITEM_CODES_M6]).toEqual(['SIEGE', 'SUPPLY', 'NATION', 'RECRUIT']);
    const items = [...ITEM_CODES_M1, ...ITEM_CODES_M2, ...ITEM_CODES_M4, ...ITEM_CODES_M5, ...ITEM_CODES_M6];
    expect(new Set(items).size).toBe(items.length);
  });

  it('m6 gm commands dispatch by module prefix', async () => {
    // 同一前缀、同一命令名不能被两个模块认领；前缀以 - 结尾
    const prefixes = M6_GM_MODULES.flatMap((m) => m.prefixes);
    expect(new Set(prefixes).size).toBe(prefixes.length);
    for (const p of prefixes) expect(p.endsWith('-')).toBe(true);
    const commands = M6_GM_MODULES.flatMap((m) => m.commands);
    expect(new Set(commands).size).toBe(commands.length);
    // 不抢已有的 GM 命令（econ-report、rank-set 等仍由 gm.ts 自己处理）
    for (const old of ['econ-report', 'rank-set', 'pool-add', 'auction-finish', 'week-roll', 'planet-dev', 'structure-finish', 'march-finish', 'battle-sim']) {
      expect(m6GmModuleOf(old)).toBeNull();
    }
    expect(m6GmModuleOf('nation-info')?.name).toBe('玩家势力');
    expect(m6GmModuleOf('ai-report')?.name).toBe('战略 AI');
    expect(m6GmModuleOf('no-such')).toBeNull();

    // 精确命令名优先于前缀；最长前缀优先
    const calls: string[] = [];
    const mk = (name: string, commands: string[], prefixes: string[]): M6GmModule => ({
      name,
      commands,
      prefixes,
      usage: [],
      run: async (cmd) => {
        calls.push(`${name}:${cmd}`);
        return true;
      },
    });
    const mods = [mk('siege', [], ['capture-']), mk('tools', ['capture-finish'], []), mk('long', [], ['capture-x-'])];
    const ctx = { db: null as unknown as Db, makeGame: () => null as unknown as GameServer, charIdOf: async () => 0, out: () => undefined };
    expect(await runM6Gm('capture-finish', [], ctx, mods)).toBe(true);
    expect(await runM6Gm('capture-status', [], ctx, mods)).toBe(true);
    expect(await runM6Gm('capture-x-1', [], ctx, mods)).toBe(true);
    expect(await runM6Gm('other', [], ctx, mods)).toBe(false);
    expect(calls).toEqual(['tools:capture-finish', 'siege:capture-status', 'long:capture-x-1']);
    // 空壳模块还没有命令：交回 gm.ts 打印用法
    expect(await runM6Gm('nation-info', [], ctx)).toBe(false);
  });

  it('m6 tables exist after migrations and modules register', async () => {
    g = await startGame();
    const db = g.db;
    const rows = await db.query<{ table_name: string }>(`select table_name from information_schema.tables where table_schema = 'public' and table_name = any($1)`, [M6_TABLES]);
    expect(rows.map((r) => r.table_name).sort()).toEqual([...M6_TABLES].sort());
    const cols = async (table: string, names: string[]) =>
      (await db.query<{ column_name: string }>(`select column_name from information_schema.columns where table_name = $1 and column_name = any($2)`, [table, names]))
        .map((r) => r.column_name)
        .sort();
    expect(await cols('planet_state', ['controller_key', 'controlled_at'])).toEqual(['controlled_at', 'controller_key']);
    const captive = ['owner_type', 'captor_type', 'captor_id', 'captured_at', 'release_at', 'persuade_at', 'rest_until', 'killed_at'];
    expect(await cols('npc_commander', captive)).toEqual([...captive].sort());
    expect(await cols('fleet', ['owner_type'])).toEqual(['owner_type']);

    // 现有写法建的舰队 = character；势力舰队的 owner_id 必须是负数编码
    const p = await makePlayer(g.game, '骨架六号');
    const f = await insertFleet(db, { ownerId: p.characterId, name: '一号', systemId: 30_000_001, stationId: null, at: 1, rentPaidUntil: 1 });
    const [row] = await db.query<{ owner_type: string }>(`select owner_type from fleet where id = $1`, [f.id]);
    expect(row.owner_type).toBe('character');
    const npc = encodeFleetOwner({ type: 'npcFaction', faction: 'xuanqiong' });
    await db.query(`insert into fleet (owner_type, owner_id, name, system_id, created_at, updated_at) values ($1, $2, '讨伐', 30000001, 1, 1)`, [npc.ownerType, npc.ownerId]);
    await expect(db.query(`insert into fleet (owner_type, owner_id, name, system_id, created_at, updated_at) values ('playerFaction', 3, '错', 30000001, 1, 1)`)).rejects.toThrow();
    // 外交一对关系的规范顺序（side_a < side_b）
    await expect(db.query(`insert into diplomacy (side_a, side_b, since, updated_at) values ('pf:1', 'nomos', 1, 1)`)).rejects.toThrow();

    // sendTo 能给在线角色推送 M6 的四种推送；Notify 横幅负载带上 type、goto、id
    const c = await TestClient.connect(g.port, p.email, p.password);
    clients.push(c);
    await c.waitFor((x) => x.type === MsgType.Welcome);
    g.game.sendTo(p.characterId, MsgType.NationUpdate, { factionId: 1, changed: ['org'] });
    expect((await c.waitFor((x) => x.type === MsgType.NationUpdate)).payload).toEqual({ factionId: 1, changed: ['org'] });
    g.game.sendTo(p.characterId, MsgType.WarUpdate, { changed: ['wars'], warIds: [2] });
    expect((await c.waitFor((x) => x.type === MsgType.WarUpdate)).payload).toEqual({ changed: ['wars'], warIds: [2] });
    g.game.sendTo(p.characterId, MsgType.SiegeUpdate, { planetIds: [40_000_001], changed: ['capture'] });
    expect((await c.waitFor((x) => x.type === MsgType.SiegeUpdate)).payload).toEqual({ planetIds: [40_000_001], changed: ['capture'] });
    g.game.sendTo(p.characterId, MsgType.NotificationUpdate, { unread: 3 });
    expect((await c.waitFor((x) => x.type === MsgType.NotificationUpdate)).payload).toEqual({ unread: 3 });
    g.game.sendTo(p.characterId, MsgType.Notify, { level: 'urgent', text: '乾-07 遭到攻击', type: 'planetAttacked', goto: 'system:30000001', id: 9 });
    expect((await c.waitFor((x) => x.type === MsgType.Notify && (x.payload as { id?: number }).id === 9)).payload).toMatchObject({ type: 'planetAttacked', goto: 'system:30000001', id: 9 });

    // M6 事件可以收发
    const got: string[] = [];
    g.game.events.on('controlChanged', (e) => {
      got.push(`control:${e.level}:${e.targetId}:${e.to}:${e.reason}`);
    });
    g.game.events.on('notifyEvent', (e) => {
      got.push(`notify:${e.type}:${e.recipients.length}`);
    });
    g.game.events.on('warScored', (e) => {
      got.push(`war:${e.warId}:${e.scoreA}`);
    });
    await g.game.events.emit('controlChanged', { level: 'planet', targetId: 40_000_001, from: 'xuanqiong', to: 'pf:1', reason: 'capture', at: 1 });
    await g.game.events.emit('notifyEvent', { type: 'controlChanged', recipients: [{ kind: 'polity', key: 'pf:1' }], title: '易主', text: '星球易主' });
    await g.game.events.emit('warScored', { warId: 4, reason: 'planet', side: 'a', delta: 10, scoreA: 10, scoreB: 0, weariness: 3 });
    expect(got).toEqual(['control:planet:40000001:pf:1:capture', 'notify:controlChanged:1', 'war:4:10']);
  });
});
