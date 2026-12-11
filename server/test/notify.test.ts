import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NotificationQueryResult, NotificationUpdatePayload, OfflineSummary } from '@xj/shared/notify/types';
import { MsgType, type NotifyPayload } from '@xj/shared/protocol/messages';
import { insertCorp, insertMember } from '../src/corp/corpRepo';
import { openDb, type Db } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertDelegationLog } from '../src/military/delegationRepo';
import { notifyOf } from '../src/notify/index';
import type { NotifyRecipient } from '../src/services';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

/**
 * 站内通知（M6 任务 10）。2026-12-09 用户拍板去掉邮件和浏览器推送，这里只测站内通知中心、横幅、合并和离线摘要。
 */
const MIN = 60_000;
const HOUR = 3_600_000;
let clock = Date.UTC(2026, 11, 16, 12, 0, 0);
let game: GameServer;
let db: Db;
let port = 0;
const newGame = () => new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(11), log: () => {}, now: () => clock });

const N = () => notifyOf(game);
const planets = Object.values(map.planets);
const one = (id: number): NotifyRecipient[] => [{ kind: 'character', id }];

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = newGame();
  port = await game.start();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

describe('M6 站内通知（服务器）', () => {
  it('in-app notify reaches online and offline players', async () => {
    const a = await makePlayer(game, '在线甲');
    const b = await makePlayer(game, '离线乙');
    const online = new Promise<void>((r) => game.events.on('characterOnline', ({ charId }) => void (charId === a.characterId && r())));
    const client = await TestClient.connect(port, a.username, a.password);
    await client.waitFor((f) => f.type === MsgType.Welcome);
    await online;

    const p = planets[0];
    // 经事件总线发（各模块的用法）
    await game.events.emit('notifyEvent', {
      type: 'planetAttacked',
      recipients: [...one(a.characterId), ...one(b.characterId)],
      title: `${p.name} 遭到攻击`,
      text: '敌方兵力约 40 艘，护盾剩余 62%',
      data: { planetId: p.id },
    });
    // 在线的甲：站内通知 + NotificationUpdate + 紧急横幅（type、goto、id）
    const upd = await client.waitFor((f) => f.type === MsgType.NotificationUpdate);
    const u = upd.payload as NotificationUpdatePayload;
    expect(u.unread).toBe(1);
    expect(u.added?.[0]).toMatchObject({ type: 'planetAttacked', level: 'urgent', goto: `system:${p.systemId}`, count: 1, readAt: null });
    const banner = (await client.waitFor((f) => f.type === MsgType.Notify && (f.payload as NotifyPayload).type === 'planetAttacked')).payload as NotifyPayload;
    expect(banner).toMatchObject({ level: 'urgent', type: 'planetAttacked', goto: `system:${p.systemId}`, id: u.added?.[0].id });
    // 离线的乙：通知存进站内，上线后能查到
    const bList = (await N().query(b.characterId, {})) as NotificationQueryResult;
    expect(bList.unread).toBe(1);
    expect(bList.items[0].title).toBe(`${p.name} 遭到攻击`);

    // 客户端查询与标记已读
    const q = (await client.request(MsgType.NotificationQuery, {})).payload as NotificationQueryResult;
    expect(q.items).toHaveLength(1);
    expect(q.unread).toBe(1);
    const mk = await client.request(MsgType.NotificationMark, { all: true });
    expect(mk.type).toBe(MsgType.Ok);
    expect((mk.payload as { unread: number }).unread).toBe(0);
    client.close();
  });

  it('merge within 10 minutes', async () => {
    const c = await makePlayer(game, '合并丙');
    const p = planets[10];
    const t0 = clock;
    // 同一合并键 10 分钟内只发 1 条，后续计数累加
    for (let i = 0; i < 3; i++) {
      await N().emit('planetAttacked', one(c.characterId), { title: `${p.name} 遭到攻击`, text: `第 ${i + 1} 波`, data: { planetId: p.id } });
      clock += MIN;
    }
    let list = (await N().query(c.characterId, {})) as NotificationQueryResult;
    expect(list.items).toHaveLength(1);
    expect(list.items[0].count).toBe(3);
    expect(list.items[0].text).toBe('第 3 波');
    // 10 分钟后同一星球再被攻击：新发一条
    clock = t0 + 11 * MIN;
    await N().emit('planetAttacked', one(c.characterId), { title: `${p.name} 遭到攻击`, text: '又来了', data: { planetId: p.id } });
    list = (await N().query(c.characterId, {})) as NotificationQueryResult;
    expect(list.items).toHaveLength(2);
    expect(list.unread).toBe(2);
    // 按级别筛选
    await N().emit('skillTrained', one(c.characterId), { title: '技能训练完成', text: '导航 已练到 2 级', goto: 'window:skills' });
    expect(((await N().query(c.characterId, { level: 'normal' })) as NotificationQueryResult).items.map((n) => n.type)).toEqual(['skillTrained']);
  });

  it('gm test creates in-app notification', async () => {
    const d = await makePlayer(game, '测试丁');
    const client = await TestClient.connect(port, d.username, d.password);
    await client.waitFor((f) => f.type === MsgType.Welcome);
    const r = await N().test(d.characterId);
    const u = (await client.waitFor((f) => f.type === MsgType.NotificationUpdate)).payload as NotificationUpdatePayload;
    expect(u.added?.[0]).toMatchObject({ id: r.id, type: 'system', level: 'normal', title: '通知测试' });
    expect(((await N().query(d.characterId, {})) as NotificationQueryResult).unread).toBe(1);
    client.close();
  });

  it('offline summary', async () => {
    const m = await makePlayer(game, '摘要癸');
    const client = await TestClient.connect(port, m.username, m.password);
    await client.waitFor((f) => f.type === MsgType.Welcome);
    await new Promise((r) => setTimeout(r, 20));
    const offAt = clock;
    client.close();
    for (let i = 0; i < 100; i++) {
      const [row] = await db.query<{ last_offline_at: number | null }>(`select last_offline_at from notification_setting where character_id = $1`, [m.characterId]);
      if (row?.last_offline_at != null) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    clock += HOUR;
    const p = planets[60];
    await N().emit('controlChanged', one(m.characterId), {
      title: `${p.name} 易主`,
      text: '被攻占',
      data: { planetId: p.id, systemId: p.systemId, from: 'xuanqiong', to: 'pf:1' },
    });
    await N().emit('fleetLost', one(m.characterId), { title: '第一舰队全灭', text: '全灭', data: { fleetId: 9, loss: { kind: 'fleet', name: '第一舰队', systemId: p.systemId } } });
    const [battle] = await db.query<{ id: number }>(`insert into battle (system_id, mode, started_at, ended_at) values ($1, 'numeric', $2, $2) returning id`, [p.systemId, clock]);
    await db.query(`insert into battle_report (battle_id, system_id, owner_ids, payload, created_at) values ($1, $2, $3::jsonb, '{}'::jsonb, $4)`, [
      battle.id,
      p.systemId,
      JSON.stringify([m.characterId]),
      clock,
    ]);
    const captain = await makePlayer(game, '离线托管官', 'xuanqiong', { skills: 'starter' });
    await insertDelegationLog(db, { grantorId: m.characterId, granteeId: captain.characterId, fleetId: null, action: '变更防御预案', at: clock });
    const s = (await N().offlineSummary(m.characterId, {})) as OfflineSummary;
    expect(s.since).toBe(offAt);
    expect(s.until).toBe(clock);
    expect(s.territory).toEqual([{ planetId: p.id, from: 'xuanqiong', to: 'pf:1', at: clock }]);
    expect(s.losses).toEqual([{ kind: 'fleet', name: '第一舰队', systemId: p.systemId, at: clock }]);
    expect(s.reports).toEqual([{ id: expect.any(Number), systemId: p.systemId, at: clock, title: `${map.systems[p.systemId].name} 战报` }]);
    expect(s.delegation).toEqual([{ at: clock, granteeName: '离线托管官', action: '变更防御预案', fleetId: null }]);
    expect(s.unreadNotifications).toBe(2);
    // 上线后经消息查询
    const again = await TestClient.connect(port, m.username, m.password);
    await again.waitFor((f) => f.type === MsgType.Welcome);
    const r = (await again.request(MsgType.OfflineSummaryQuery, {})).payload as OfflineSummary;
    expect(r.territory).toHaveLength(1);
    again.close();
  });

  it('recipients resolve corp polity delegates', async () => {
    const lead = await makePlayer(game, '军团长子', 'xuanqiong');
    const mate = await makePlayer(game, '团员丑', 'xuanqiong');
    const other = await makePlayer(game, '外人寅', 'yaoguang');
    const corp = await db.tx(async (q) => {
      const c = await insertCorp(q, { name: '通知测试军团', ticker: 'NTF', faction: 'xuanqiong', leaderId: lead.characterId, description: '', at: clock });
      await insertMember(q, lead.characterId, c.id, [], clock);
      await insertMember(q, mate.characterId, c.id, [], clock);
      return c;
    });
    expect(await N().resolve([{ kind: 'corp', id: corp.id }])).toEqual([lead.characterId, mate.characterId]);
    // 势力成员：效忠者（玩家势力按 loyalty = pf:<编号>）
    await db.query(`update character set loyalty = 'pf:7', loyalty_changed_at = $2 where id = $1`, [other.characterId, clock]);
    expect(await N().resolve([{ kind: 'polity', key: 'pf:7' }])).toEqual([other.characterId]);
    const npc = await N().resolve([{ kind: 'polity', key: 'xuanqiong' }]);
    expect(npc).toContain(lead.characterId);
    expect(npc).not.toContain(other.characterId);
    // 授权人：未过期的被授权人
    await db.query(`insert into delegation (grantor_id, grantee_id, created_at) values ($1, $2, $3)`, [lead.characterId, other.characterId, clock]);
    await db.query(`insert into delegation (grantor_id, grantee_id, expires_at, created_at) values ($1, $2, $3, $3)`, [lead.characterId, mate.characterId, clock - 1]);
    expect(await N().resolve([{ kind: 'delegates', ownerId: lead.characterId }])).toEqual([other.characterId]);
    // 去重
    const r = await N().emit('delegationUsed', [{ kind: 'corp', id: corp.id }, { kind: 'character', id: mate.characterId }], { title: '授权被使用', text: '调动了第一舰队' });
    expect(r.created).toHaveLength(2);
  });
});
