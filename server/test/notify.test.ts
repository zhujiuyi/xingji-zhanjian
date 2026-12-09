import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NotificationQueryResult, NotificationSettings, NotificationUpdatePayload, OfflineSummary, PushDeviceView } from '@xj/shared/notify/types';
import { MsgType, type NotifyPayload } from '@xj/shared/protocol/messages';
import { insertCorp, insertMember } from '../src/corp/corpRepo';
import { openDb, type Db } from '../src/db/db';
import { GameServer } from '../src/game';
import { notifyOf, PushGoneError, type EmailTransport, type PushTarget, type PushTransport } from '../src/notify/index';
import { outboxOf } from '../src/notify/notifyRepo';
import { inDnd, localMinuteOfDay } from '../src/notify/rules';
import type { NotifyRecipient } from '../src/services';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

const MIN = 60_000;
const HOUR = 3_600_000;
let clock = Date.UTC(2026, 11, 16, 12, 0, 0);
let game: GameServer;
let db: Db;
let port = 0;
const newGame = () => new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(11), log: () => {}, now: () => clock });

/** 假邮件：记下发出的信；fail = true 时抛错 */
const mails: { to: string; subject: string; text: string }[] = [];
let mailFail = false;
const fakeEmail: EmailTransport = {
  async send(to, mail) {
    if (mailFail) throw new Error('SMTP 暂时不可用');
    mails.push({ to, ...mail });
  },
};
/** 假推送：记下发出的推送；gone 里的 endpoint 当作已失效 */
const pushes: { endpoint: string; payload: { title: string; body: string; url: string | null; goto: string | null; id: number | null } }[] = [];
const gone = new Set<string>();
const fakePush: PushTransport = {
  async send(target: PushTarget, payload: string) {
    if (gone.has(target.endpoint)) throw new PushGoneError('410');
    pushes.push({ endpoint: target.endpoint, payload: JSON.parse(payload) });
  },
};
const BASE = 'https://game.example';
const N = () => notifyOf(game);
const useFakes = () => N().configureChannels({ email: fakeEmail, push: fakePush, vapidPublicKey: 'BTestVapidKey', publicBaseUrl: BASE });
const planets = Object.values(map.planets);
const one = (id: number): NotifyRecipient[] => [{ kind: 'character', id }];
const sub = (charId: number, name: string) => N().subscribe(charId, { endpoint: `https://push.example/${name}`, keys: { p256dh: 'BPk_ey-123', auth: 'AuTh_456' }, label: name });
/** 等服务器处理完断线 */
async function waitOffline(charId: number): Promise<void> {
  for (let i = 0; i < 200 && game.sessions.has(charId); i++) await new Promise((r) => setTimeout(r, 10));
  expect(game.sessions.has(charId)).toBe(false);
}
const emailOfChar = async (charId: number) =>
  (await db.query<{ email: string }>(`select a.email from character c join account a on a.id = c.account_id where c.id = $1`, [charId]))[0].email;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = newGame();
  port = await game.start();
  useFakes();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

describe('M6 离线通知（服务器）', () => {
  it('online gets in-app only', async () => {
    const a = await makePlayer(game, '在线甲');
    const b = await makePlayer(game, '离线乙');
    await sub(b.characterId, 'b-pc');
    const online = new Promise<void>((r) => game.events.on('characterOnline', ({ charId }) => void (charId === a.characterId && r())));
    const client = await TestClient.connect(port, a.email, a.password);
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
    // 在线的甲：站内通知 + NotificationUpdate + 紧急横幅（type、goto、id），没有外推
    const upd = await client.waitFor((f) => f.type === MsgType.NotificationUpdate);
    const u = upd.payload as NotificationUpdatePayload;
    expect(u.unread).toBe(1);
    expect(u.added?.[0].type).toBe('planetAttacked');
    expect(u.added?.[0].goto).toBe(`system:${p.systemId}`);
    const banner = (await client.waitFor((f) => f.type === MsgType.Notify && (f.payload as NotifyPayload).type === 'planetAttacked')).payload as NotifyPayload;
    expect(banner).toMatchObject({ level: 'urgent', type: 'planetAttacked', goto: `system:${p.systemId}`, id: u.added?.[0].id });
    expect(await outboxOf(db, a.characterId)).toHaveLength(0);
    // 离线的乙：站内 + 邮件 + 浏览器推送
    const ob = await outboxOf(db, b.characterId);
    expect(ob.map((o) => o.channel).sort()).toEqual(['email', 'push']);
    await N().flush();
    const bMail = await emailOfChar(b.characterId);
    expect(mails.filter((m) => m.to === bMail)).toHaveLength(1);
    expect(pushes.filter((x) => x.endpoint === 'https://push.example/b-pc')).toHaveLength(1);
    const sent = await outboxOf(db, b.characterId);
    expect(sent.every((o) => o.status === 'sent')).toBe(true);

    // 客户端查询与标记已读
    const q = (await client.request(MsgType.NotificationQuery, {})).payload as NotificationQueryResult;
    expect(q.items).toHaveLength(1);
    expect(q.unread).toBe(1);
    const mk = await client.request(MsgType.NotificationMark, { all: true });
    expect(mk.type).toBe(MsgType.Ok);
    expect((mk.payload as { unread: number }).unread).toBe(0);

    // 在线但 10 分钟没操作：视为离开，照常外推
    clock += 11 * MIN;
    await N().emit('planetAttacked', one(a.characterId), { title: `${planets[1].name} 遭到攻击`, text: '敌方兵力约 10 艘', data: { planetId: planets[1].id } });
    expect((await outboxOf(db, a.characterId)).map((o) => o.channel)).toEqual(['email']);
    // 有操作后又只发站内
    await client.request(MsgType.NotificationQuery, { limit: 5 });
    await N().emit('planetAttacked', one(a.characterId), { title: `${planets[2].name} 遭到攻击`, text: '敌方兵力约 10 艘', data: { planetId: planets[2].id } });
    expect(await outboxOf(db, a.characterId)).toHaveLength(1);
    client.close();
  });

  it('merge and rate limit per 12.3', async () => {
    const c = await makePlayer(game, '限速丙');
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
    expect(await outboxOf(db, c.characterId)).toHaveLength(1);
    // 10 分钟后同一星球再被攻击：新发一条
    clock = t0 + 11 * MIN;
    await N().emit('planetAttacked', one(c.characterId), { title: `${p.name} 遭到攻击`, text: '又来了', data: { planetId: p.id } });
    list = (await N().query(c.characterId, {})) as NotificationQueryResult;
    expect(list.items).toHaveLength(2);
    expect(await outboxOf(db, c.characterId)).toHaveLength(2);

    // 每人每渠道每小时最多 20 条，超出的合并成 1 条摘要
    for (let i = 0; i < 25; i++) {
      const pl = planets[100 + i];
      await N().emit('planetAttacked', one(c.characterId), { title: `${pl.name} 遭到攻击`, text: '敌袭', data: { planetId: pl.id } });
    }
    const ob = await outboxOf(db, c.characterId);
    const regular = ob.filter((o) => o.notification_id != null);
    const digest = ob.filter((o) => o.notification_id == null);
    expect(regular).toHaveLength(20);
    expect(digest).toHaveLength(1);
    expect(digest[0].payload).toMatchObject({ digest: true, count: 7 });
    expect(digest[0].next_at).toBe(t0 + HOUR);
    const to = await emailOfChar(c.characterId);
    await N().flush();
    expect(mails.filter((m) => m.to === to)).toHaveLength(20);
    // 窗口腾出空位时发摘要
    clock = t0 + HOUR;
    await N().flush();
    const mine = mails.filter((m) => m.to === to);
    expect(mine).toHaveLength(21);
    expect(mine[20].subject).toContain('7 条');
    // 站内通知一条不少
    expect(((await N().query(c.characterId, { limit: 100 })) as NotificationQueryResult).items).toHaveLength(27);
  });

  it('dnd lets urgent through', async () => {
    const d = await makePlayer(game, '免扰丁');
    const m = localMinuteOfDay(clock, 480);
    const settings: NotificationSettings = {
      matrix: {},
      preset: 'all',
      dnd: { start: m, end: (m + 60) % 1440, tzOffsetMin: 480, urgentBypass: true },
      minLevel: 'normal',
      alwaysExternal: false,
    };
    expect(inDnd(clock, settings.dnd)).toBe(true);
    const saved = await N().settings(d.characterId, { settings });
    expect('settings' in saved && saved.settings).toEqual(settings);
    // 重要级（易主默认 站内 + 邮件 + 推送）：免打扰里不外推
    await N().emit('controlChanged', one(d.characterId), { title: '星球易主', text: '乾-07.2 易主', data: { planetId: planets[20].id, systemId: planets[20].systemId } });
    expect(await outboxOf(db, d.characterId)).toHaveLength(0);
    // 紧急级默认穿透
    await N().emit('planetAttacked', one(d.characterId), { title: '星球遭到攻击', text: '敌袭', data: { planetId: planets[21].id } });
    expect((await outboxOf(db, d.characterId)).map((o) => o.channel)).toEqual(['email']);
    // 关掉穿透后紧急级也不外推
    await N().settings(d.characterId, { settings: { ...settings, dnd: { ...settings.dnd, urgentBypass: false } } });
    await N().emit('planetAttacked', one(d.characterId), { title: '星球遭到攻击', text: '敌袭', data: { planetId: planets[22].id } });
    expect(await outboxOf(db, d.characterId)).toHaveLength(1);
    // 站内照常
    expect(((await N().query(d.characterId, {})) as NotificationQueryResult).items).toHaveLength(3);
    // 预设“只要紧急”：重要级只发站内；外推最低级别：低于它不外推
    await N().settings(d.characterId, { settings: { ...settings, dnd: { start: 0, end: 0, tzOffsetMin: 0, urgentBypass: true }, preset: 'urgentOnly' } });
    await N().emit('controlChanged', one(d.characterId), { title: '星球易主', text: '易主', data: { planetId: planets[23].id, systemId: planets[23].systemId } });
    expect(await outboxOf(db, d.characterId)).toHaveLength(1);
    await N().settings(d.characterId, { settings: { ...settings, dnd: { start: 0, end: 0, tzOffsetMin: 0, urgentBypass: true }, minLevel: 'urgent' } });
    await N().emit('controlChanged', one(d.characterId), { title: '星球易主', text: '易主', data: { planetId: planets[24].id, systemId: planets[24].systemId } });
    expect(await outboxOf(db, d.characterId)).toHaveLength(1);
    // 不合法的设置被拒绝
    expect(await N().settings(d.characterId, { settings: { ...settings, dnd: { ...settings.dnd, start: 2000 } } })).toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('outbox survives restart', async () => {
    const e = await makePlayer(game, '重启戊');
    mailFail = true;
    await N().emit('warDeclared', one(e.characterId), { title: '宣战生效', text: '对方对我宣战', data: { warId: 1 } });
    await N().flush();
    let [row] = await outboxOf(db, e.characterId);
    expect(row).toMatchObject({ status: 'pending', attempts: 1, next_at: clock + 60_000 });
    // 停服重启（同一个库），发件箱还在；新进程按到期时刻接着发
    await game.shutdown();
    game = newGame();
    port = await game.start();
    useFakes();
    mailFail = false;
    clock += 30_000;
    await N().flush();
    [row] = await outboxOf(db, e.characterId);
    expect(row.status).toBe('pending');
    clock += 31_000;
    await game.scheduler.runDue(clock + 10_000);
    [row] = await outboxOf(db, e.characterId);
    expect(row).toMatchObject({ status: 'sent', attempts: 2 });
    const to = await emailOfChar(e.characterId);
    expect(mails.filter((m) => m.to === to)).toHaveLength(1);
    const n = ((await N().query(e.characterId, {})) as NotificationQueryResult).items[0];
    expect(n.pushed).toEqual(['email']);
  });

  it('retries 1 5 15 minutes then marks push failed', async () => {
    const f = await makePlayer(game, '失败己');
    mailFail = true;
    await N().emit('warDeclared', one(f.characterId), { title: '宣战生效', text: '对方对我宣战', data: { warId: 2 } });
    await N().flush();
    for (const delay of [60, 300, 900]) {
      const [row] = await outboxOf(db, f.characterId);
      expect(row.status).toBe('pending');
      expect(row.next_at).toBe(clock + delay * 1000);
      clock += delay * 1000;
      await N().flush();
    }
    const [row] = await outboxOf(db, f.characterId);
    expect(row).toMatchObject({ status: 'failed', attempts: 4 });
    const n = ((await N().query(f.characterId, {})) as NotificationQueryResult).items[0];
    expect(n.pushFailed).toEqual(['email']);
    mailFail = false;
  });

  it('email omits fleet composition', async () => {
    const g = await makePlayer(game, '情报庚');
    await sub(g.characterId, 'g-pc');
    const shipNames = Object.keys(pack.ships)
      .map((k) => pack.names[k])
      .filter((x) => x && x.length >= 2)
      .slice(0, 2);
    expect(shipNames).toHaveLength(2);
    const p = planets[30];
    const composition = `敌方舰队编成：12 艘${shipNames[0]}、3 艘${shipNames[1]}`;
    await N().emit('planetAttacked', one(g.characterId), {
      title: `${p.name} 遭到攻击`,
      text: `${composition}；护盾剩余 62%`,
      externalText: '敌方兵力约 15 艘（含 3 艘战列级），护盾剩余 62%',
      data: { planetId: p.id, composition: [{ typeKey: Object.keys(pack.ships)[0], count: 12 }] },
    });
    // 没写外推正文时用站内正文，但舰船型号被过滤
    await N().emit('captureDeviceDeployed', one(g.characterId), { title: `${p.name} 出现占领装置`, text: `${composition}；正在部署`, data: { planetId: p.id } });
    await N().flush();
    const to = await emailOfChar(g.characterId);
    const mine = mails.filter((m) => m.to === to);
    expect(mine).toHaveLength(2);
    expect(mine[0].subject).toBe(`【紧急】${p.name} 遭到攻击`);
    expect(mine[0].text).toContain('敌方兵力约 15 艘');
    expect(mine[0].text).toContain(`${BASE}/?goto=system:${p.systemId}`);
    const pg = pushes.filter((x) => x.endpoint === 'https://push.example/g-pc');
    expect(pg).toHaveLength(2);
    // 写了外推正文：邮件和推送只用它；data 永远不外推
    for (const m of [mine[0].subject + mine[0].text, pg[0].payload.title + pg[0].payload.body]) {
      expect(m).not.toContain('编成');
      expect(m).not.toContain('typeKey');
    }
    // 两种情况下舰船型号都不出现
    for (const m of [...mine.map((x) => x.subject + x.text), ...pg.map((x) => x.payload.title + x.payload.body)]) {
      for (const n of shipNames) expect(m).not.toContain(n);
    }
    expect(pg[0].payload.url).toBe(`${BASE}/?goto=system:${p.systemId}`);
    expect([...pg[0].payload.body].length).toBeLessThanOrEqual(pack.notify.pushBodyMax);
    // 站内保留完整内容
    const items = ((await N().query(g.characterId, {})) as NotificationQueryResult).items;
    expect(items.find((x) => x.type === 'planetAttacked')!.text).toContain(shipNames[0]);
  });

  it('unconfigured channels are disabled', async () => {
    const h = await makePlayer(game, '停用辛');
    await sub(h.characterId, 'h-pc');
    N().configureChannels({ email: null, push: null });
    try {
      const v = await N().settings(h.characterId, {});
      expect('channels' in v && v.channels).toEqual({ email: 'unconfigured', push: 'unconfigured', vapidPublicKey: null });
      await N().emit('planetAttacked', one(h.characterId), { title: '星球遭到攻击', text: '敌袭', data: { planetId: planets[40].id } });
      expect(await outboxOf(db, h.characterId)).toHaveLength(0);
      expect(((await N().query(h.characterId, {})) as NotificationQueryResult).items).toHaveLength(1);
      expect(await N().test(h.characterId)).toEqual({ email: 'unconfigured', push: 0 });
    } finally {
      useFakes();
    }
    // 配好以后：渠道可用、一键测试向邮箱和每台设备各发一条
    const v = await N().settings(h.characterId, {});
    expect('channels' in v && v.channels).toEqual({ email: 'ok', push: 'ok', vapidPublicKey: 'BTestVapidKey' });
    clock += 2 * MIN;
    expect(await N().test(h.characterId)).toEqual({ email: 'queued', push: 1 });
    expect(pushes.filter((x) => x.endpoint === 'https://push.example/h-pc')).toHaveLength(1);
    expect(await N().test(h.characterId)).toMatchObject({ code: 'ON_COOLDOWN' });
  });

  it('push devices register and unregister', async () => {
    const k = await makePlayer(game, '设备壬');
    const client = await TestClient.connect(port, k.email, k.password);
    await client.waitFor((f) => f.type === MsgType.Welcome);
    const keys = { p256dh: 'BPk_ey-123', auth: 'AuTh_456' };
    let r = await client.request(MsgType.PushSubscribe, { endpoint: 'https://push.example/k-1', keys, label: '家里电脑' });
    expect(r.type).toBe(MsgType.Ok);
    r = await client.request(MsgType.PushSubscribe, { endpoint: 'https://push.example/k-2', keys, label: '公司电脑' });
    let devices = (r.payload as { devices: PushDeviceView[] }).devices;
    expect(devices.map((d) => d.label)).toEqual(['家里电脑', '公司电脑']);
    // 同一浏览器重新登记：不重复
    r = await client.request(MsgType.PushSubscribe, { endpoint: 'https://push.example/k-1', keys, label: '家里电脑（新）' });
    devices = (r.payload as { devices: PushDeviceView[] }).devices;
    expect(devices).toHaveLength(2);
    expect((await client.request(MsgType.PushSubscribe, { endpoint: 'http://insecure.example/x', keys })).type).toBe(MsgType.Error);
    // 设置页能看到设备
    const v = (await client.request(MsgType.NotificationSettings, {})).payload as { devices: PushDeviceView[] };
    expect(v.devices).toHaveLength(2);
    // 按编号删除
    r = await client.request(MsgType.PushUnsubscribe, { id: devices[0].id });
    expect((r.payload as { devices: PushDeviceView[] }).devices.map((d) => d.label)).toEqual(['公司电脑']);
    client.close();
    await waitOffline(k.characterId);
    // 推送服务返回“订阅已失效”：自动删除该设备
    gone.add('https://push.example/k-2');
    await N().emit('planetAttacked', one(k.characterId), { title: '星球遭到攻击', text: '敌袭', data: { planetId: planets[50].id } });
    await N().flush();
    expect(await N().devices(k.characterId)).toHaveLength(0);
    expect((await outboxOf(db, k.characterId)).find((o) => o.channel === 'push')).toMatchObject({ status: 'dropped', last_error: 'subscriptionGone' });
    // 按 endpoint 删除
    await sub(k.characterId, 'k-3');
    expect(await N().unsubscribe(k.characterId, { endpoint: 'https://push.example/k-3' })).toEqual({ devices: [] });
  });

  it('offline summary', async () => {
    const m = await makePlayer(game, '摘要癸');
    const client = await TestClient.connect(port, m.email, m.password);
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
    const s = (await N().offlineSummary(m.characterId, {})) as OfflineSummary;
    expect(s.since).toBe(offAt);
    expect(s.until).toBe(clock);
    expect(s.territory).toEqual([{ planetId: p.id, from: 'xuanqiong', to: 'pf:1', at: clock }]);
    expect(s.losses).toEqual([{ kind: 'fleet', name: '第一舰队', systemId: p.systemId, at: clock }]);
    expect(s.reports).toEqual([{ id: expect.any(Number), systemId: p.systemId, at: clock, title: `${map.systems[p.systemId].name} 战报` }]);
    expect(s.unreadNotifications).toBe(2);
    // 上线后经消息查询
    const again = await TestClient.connect(port, m.email, m.password);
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
