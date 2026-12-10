import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGlite } from '@electric-sql/pglite';
import type { GmAccountSearch, GmAction, GmActionResult, GmAuditView, GmIdentity, GmLeagueView, GmMapExport, GmMapView, GmSimulationView } from '@xj/shared/admin/types';
import { MsgType, type NotifyPayload } from '@xj/shared/protocol/messages';
import { hashPassword } from '../src/auth/passwords';
import { insertAccount } from '../src/db/repos/accountRepo';
import { balanceOf } from '../src/db/repos/walletRepo';
import type { AccountRole } from '../src/db/rows';
import { makePlayer, startGame, stopGame, TestClient } from './gameHelpers';
import { pack } from './helpers';

let state: Awaited<ReturnType<typeof startGame>>;
const password = 'gm-web-password';
let nextKey = 0;

beforeEach(async () => { state = await startGame({ tickMs: 0 }); });
afterEach(async () => { if (state) await stopGame(state); });

async function staff(role: AccountRole, name: string) {
  return insertAccount(state.db, { email: `${name}@test.local`, role, status: 'active', passwordHash: await hashPassword(password) });
}

async function http<T>(path: string, options: { cookie?: string; body?: object; origin?: string } = {}) {
  const headers = new Headers();
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.origin) headers.set('origin', options.origin);
  if (options.body) headers.set('content-type', 'application/json');
  const res = await fetch(`http://localhost:${state.port}${path}`, { method: options.body ? 'POST' : 'GET', headers, body: options.body ? JSON.stringify(options.body) : undefined });
  return { status: res.status, value: await res.json() as T, cookie: res.headers.get('set-cookie') ?? '', headers: res.headers };
}

async function login(email: string) {
  const response = await http<GmIdentity>('/api/gm/login', { body: { email, password } });
  expect(response.status, JSON.stringify(response.value)).toBe(200);
  expect(response.cookie).toMatch(/xj_gm_session=[a-f0-9]+; Path=\/api\/gm; HttpOnly; SameSite=Strict/);
  return response.cookie.split(';')[0];
}

function action(cookie: string, input: GmAction, key = (++nextKey).toString(16).padStart(32, '0')) {
  return http<GmActionResult>('/api/gm/action', { cookie, body: { requestKey: key, action: input } });
}

async function done(cookie: string, input: GmAction) {
  const r = await action(cookie, input);
  expect(r.status, JSON.stringify(r.value)).toBe(200);
  return r.value;
}

describe('web GM console', () => {
  it('restores the archive created by an authenticated GM backup request',async()=>{
    const temp=await mkdtemp(join(tmpdir(),'xj-gm-backup-'));
    const previous=process.env.BACKUP_DIR;
    process.env.BACKUP_DIR=temp;
    try{
      const admin=await staff('gmAdmin','archive-admin');
      const cookie=await login(admin.email);
      const job=await done(cookie,{kind:'backup'});
      await state.game.scheduler.runDue(state.game.now()+11_000);
      const [row]=await state.db.query<{result:{status:string;file:string}}>('select result from audit_gm where id=$1',[job.auditId]);
      expect(row.result.status).toBe('ready');
      const bytes=await readFile(join(temp,'manual',row.result.file));
      const restored=new PGlite({loadDataDir:new Blob([new Uint8Array(bytes)])});
      try{expect((await restored.query('select id from account where email=$1',[admin.email])).rows).toHaveLength(1);}
      finally{await restored.close();}
    }finally{
      if(previous===undefined)delete process.env.BACKUP_DIR;else process.env.BACKUP_DIR=previous;
      await rm(temp,{recursive:true,force:true});
    }
  });
  it('issues an invite, activates and resets its account, renames and recovers an undocked pilot',async()=>{
    const gm=await staff('gmAdmin','support-admin');
    const cookie=await login(gm.email);
    const invite=await done(cookie,{kind:'issueInvite'});
    const email='invited-support@test.local';
    const registration=await http('/api/register',{body:{email,password,invite:invite.oneTimeValue}});
    expect(registration.status).toBe(200);
    const [account]=await state.db.query<{id:number}>('select id from account where email=$1',[email]);
    await done(cookie,{kind:'activate',accountId:account.id});
    const reset=await done(cookie,{kind:'resetPassword',accountId:account.id});
    expect((await http('/api/login',{body:{email,password:reset.oneTimeValue}})).status).toBe(200);
    const [audit]=await state.db.query<{result:{reset:boolean}}>('select result from audit_gm where id=$1',[reset.auditId]);
    expect(audit.result).toEqual({reset:true});
    const pilot=await makePlayer(state.game,'救援测试员');
    await done(cookie,{kind:'renameCharacter',charId:pilot.characterId,name:'救援试航员'});
    const client=await TestClient.connect(state.port,pilot.email,pilot.password);
    try{
      await client.waitFor(f=>f.type===MsgType.Welcome);
      expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      const rescued=await done(cookie,{kind:'rescueShip',charId:pilot.characterId});
      await vi.waitFor(()=>expect(state.game.sessions.get(pilot.characterId)?.dockedStationId).toBe(rescued.result.stationId));
      expect((await client.request(MsgType.PublicDataSettings)).type).toBe(MsgType.Ok);
    }finally{client.close();}
  });
  it('shows a filtered strategic log and economy totals to an observer', async () => {
    const observer = await staff('gmObserver', 'simulation-observer');
    const cookie = await login(observer.email);
    const now = state.game.now();
    await state.db.query(`insert into ai_log(faction_key,round,kind,text,data,at) values
      ('xuanqiong',12,'round','验收战略记录','{"candidates":[{"score":4}]}',$1),
      ('nomos',12,'round','另一势力记录','{}',$1)`, [now]);
    const response = await http<GmSimulationView>(`/api/gm/simulation?faction=xuanqiong&from=${now - 1}&until=${now}`, { cookie });
    expect(response.status, JSON.stringify(response.value)).toBe(200);
    expect(response.value.logs).toMatchObject([{ faction: 'xuanqiong', text: '验收战略记录', data: { candidates: [{ score: 4 }] } }]);
    expect(response.value.economy).toMatchObject({ money: expect.any(Number), transactions: expect.any(Number), shortages: expect.any(Array) });
  });
  it('gm web actions are audited and role restricted', async () => {
    const admin = await staff('gmAdmin', 'audit-admin');
    const observer = await staff('gmObserver', 'audit-observer');
    const profile = await makePlayer(state.game, '管理验收甲', 'xuanqiong', { skills: 'starter' });
    const player = await http('/api/login', { body: { email: profile.email, password: profile.password } });
    const playerCookie = player.cookie.split(';')[0];
    const [account] = await state.db.query<{ id: number }>('select account_id as id from character where id = $1', [profile.characterId]);
    expect((await http('/api/gm/accounts')).status).toBe(401);
    expect((await http('/api/gm/accounts', { cookie: playerCookie })).status).toBe(401);
    expect((await http('/api/gm/accounts', { cookie: playerCookie.replace('xj_session=', 'xj_gm_session=') })).status).toBe(401);
    expect((await http('/api/gm/login', { body: { email: profile.email, password: profile.password } })).status).toBe(403);
    const readOnly = await login(observer.email);
    const adminCookie = await login(admin.email);
    expect((await http('/api/me', { cookie: adminCookie.replace('xj_gm_session=', 'xj_session=') })).status).toBe(401);
    const list = await http<GmAccountSearch>(`/api/gm/accounts?q=${encodeURIComponent('管理验收甲')}`, { cookie: readOnly });
    expect(list.value.accounts).toMatchObject([{ id: account.id, character: { id: profile.characterId, name: '管理验收甲' } }]);
    expect(JSON.stringify(list.value)).not.toContain('password');
    expect(list.headers.get('cache-control')).toBe('no-store');
    const wallet: GmAction = { kind: 'currency', charId: profile.characterId, amount: 1234, reason: '验收补发' };
    const opening = await balanceOf(state.db, 'character', profile.characterId);
    expect((await action(readOnly, wallet)).status).toBe(403);
    expect((await http('/api/gm/action', { cookie: adminCookie, origin: 'https://outside.example', body: { requestKey: 'a'.repeat(32), action: wallet } })).status).toBe(403);
    expect(await balanceOf(state.db, 'character', profile.characterId)).toBe(opening);
    const credit = await action(adminCookie, wallet, 'b'.repeat(32));
    expect(credit.status, JSON.stringify(credit.value)).toBe(200);
    expect((await action(adminCookie, wallet, 'b'.repeat(32))).value).toEqual(credit.value);
    expect((await action(adminCookie, { ...wallet, amount: 1235 }, 'b'.repeat(32))).status).toBe(409);
    const debit = await done(adminCookie, { ...wallet, amount: -200 });
    expect(await balanceOf(state.db, 'character', profile.characterId)).toBe(opening + 1034);
    expect((await action(adminCookie, { ...wallet, amount: -Number.MAX_SAFE_INTEGER })).status).toBe(409);
    const walletRows = await state.db.query<{ ref_id: number; amount: number; code: string }>(
      `select ref_id, amount, code from wallet_ledger where ref_type = 'gmAudit' order by id`,
    );
    expect(walletRows).toEqual([{ ref_id: credit.value.auditId, amount: 1234, code: 'F10' }, { ref_id: debit.auditId, amount: -200, code: 'F10' }]);

    const typeKey = Object.keys(pack.items).find((key) => pack.items[key].category === 'mineral')!;
    const grant = await done(adminCookie, { kind: 'grant', charId: profile.characterId, typeKey, quantity: 3 });
    const itemId = grant.result.itemId as number;
    const reclaim = await done(adminCookie, { kind: 'reclaim', charId: profile.characterId, itemId, quantity: 2 });
    expect(reclaim.result).toMatchObject({ itemId, remaining: 1 });
    expect(await state.db.query('select code, delta from item_ledger where item_id = $1 order by id', [itemId])).toEqual([{ code: 'GM', delta: 3 }, { code: 'GM', delta: -2 }]);

    const client = await TestClient.connect(state.port, profile.email, profile.password);
    await client.waitFor((f) => f.type === MsgType.SystemEnter);
    const announce = await done(adminCookie, { kind: 'announce', title: '运维公告', text: '站内验收公告', level: 'important' });
    const systemMail=await done(adminCookie,{kind:'systemMail',title:'维护后说明',text:'新一轮航线现已开放'});
    expect(await state.db.query("select m.kind,m.subject from game_mail m join game_mail_box b on m.id=b.mail_id where b.owner_id=$1 and m.id=$2",
      [profile.characterId,systemMail.result.id])).toEqual([{kind:'system',subject:'维护后说明'}]);
    const plan = await done(adminCookie,{kind:'maintenance',cancel:false});
    expect(Number(plan.result.endAt)-Number(plan.result.startAt)).toBe(600_000);
    expect((await client.waitFor(f=>f.type===MsgType.ServerNotice)).payload).toMatchObject({kind:'maintenance',startAt:plan.result.startAt});
    await done(adminCookie,{kind:'maintenance',cancel:true});
    await client.waitFor(f=>f.type===MsgType.ServerNotice&&(f.payload as {startAt:number}).startAt===0);
    await client.waitFor((f) => f.type === MsgType.Notify && (f.payload as NotifyPayload).type === 'system' && (f.payload as NotifyPayload).text === '运维公告');
    expect(await state.db.query('select text from notification where character_id = $1 and data->>\'gmAuditId\' = $2', [profile.characterId, String(announce.auditId)])).toEqual([{ text: '站内验收公告' }]);
    const ban = await done(adminCookie, { kind: 'ban', accountId: account.id, banned: true, reason: '验收封禁' });
    await vi.waitFor(() => expect(client.closeCode).toBe(4003));
    expect((await http('/api/ws-ticket', { cookie: playerCookie, body: {} })).status).toBe(401);
    const unban = await done(adminCookie, { kind: 'ban', accountId: account.id, banned: false });
    expect(unban.result).toMatchObject({ before: 'banned', status: 'active' });
    expect((await http('/api/me', { cookie: playerCookie })).status).toBe(401);

    const audit = await http<GmAuditView>('/api/gm/audit', { cookie: readOnly });
    expect(audit.status, JSON.stringify(audit.value)).toBe(200);
    expect(audit.value.operations).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: credit.value.auditId, actorId: admin.id, action: 'currency', targetId: profile.characterId, params: expect.objectContaining({ reason: '验收补发' }) }),
      expect.objectContaining({ id: grant.auditId, action: 'grant' }), expect.objectContaining({ id: reclaim.auditId, action: 'reclaim' }),
      expect.objectContaining({ id: announce.auditId, action: 'announce' }), expect.objectContaining({ id: ban.auditId, action: 'ban', targetId: account.id }),
      expect.objectContaining({ actorId: observer.id, action: 'currency', result: expect.objectContaining({ error: 'NO_PERMISSION' }) }),
    ]));
    expect((await http('/api/gm/logout', { cookie: adminCookie, body: {} })).status).toBe(200);
    expect((await http('/api/gm/me', { cookie: adminCookie })).status).toBe(401);
  });

  it('exports a validated static map draft and records manual league results', async () => {
    const admin = await staff('gmAdmin', 'editor-admin');
    const cookie = await login(admin.email);
    const original = await http<GmMapView>('/api/gm/map', { cookie });
    expect(original.status).toBe(200);
    const [first, second] = Object.values(original.value.map.systems);
    const patch = { kind: 'mapEdit', baseVersion: original.value.baseVersion, revision: original.value.revision,
      edit: { kind: 'system', id: first.id, name: second.name, py: 'gm', skybox: first.skybox } } as const;
    expect((await action(cookie, patch)).status).toBe(400);
    const saved = await done(cookie, { ...patch, edit: { ...patch.edit, name: '后台验收星' } });
    expect(saved.result.revision).toBe(1);
    expect((await action(cookie, { ...patch, edit: { ...patch.edit, name: '旧草稿' } })).status).toBe(409);
    const exported = await http<GmMapExport>(`/api/gm/map/export?base=${patch.baseVersion}&rev=1`, { cookie });
    expect(exported.status, JSON.stringify(exported.value).slice(0, 400)).toBe(200);
    expect(exported.value.path).toBe('config/starMap/universe.json');
    expect(exported.value.map.version).not.toBe(original.value.baseVersion);
    expect(exported.value.map.systems[first.id]).toMatchObject({ name: '后台验收星', py: 'gm', pos: first.pos, gateIds: first.gateIds });
    expect(state.game.map.systems[first.id].name).toBe(first.name);

    const a = await makePlayer(state.game, '联赛验收甲', 'xuanqiong', { skills: 'starter' });
    const b = await makePlayer(state.game, '联赛验收乙', 'xuanqiong', { skills: 'starter' });
    const { leagueId } = (await done(cookie, { kind: 'leagueCreate', name: '验收联赛' })).result as { leagueId: number };
    await done(cookie, { kind: 'leagueEnter', leagueId, charId: a.characterId });
    const schedule = { kind: 'leaguePair', leagueId, firstId: a.characterId, secondId: b.characterId, at: state.game.now() + 60_000 } as const;
    expect((await action(cookie, schedule)).status).toBe(400);
    await done(cookie, { kind: 'leagueEnter', leagueId, charId: b.characterId });
    const { matchId } = (await done(cookie, schedule)).result as { matchId: number };
    await done(cookie, { kind: 'leagueResult', leagueId, matchId, firstScore: 2, secondScore: 1 });
    const leagues = await http<{ rows: GmLeagueView[] }>('/api/gm/leagues', { cookie });
    expect(leagues.value.rows).toMatchObject([{ id: leagueId, fixtures: [{ id: matchId, firstScore: 2, secondScore: 1 }] }]);
    const audit = await state.db.query<{ action: string }>('select action from audit_gm where actor_account_id = $1 order by id', [admin.id]);
    expect(audit.map((r) => r.action)).toEqual(expect.arrayContaining(['mapEdit', 'mapExport', 'leagueCreate', 'leagueEnter', 'leaguePair', 'leagueResult']));
  });
});
