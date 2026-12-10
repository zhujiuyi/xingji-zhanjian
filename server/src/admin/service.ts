import { createHash, randomBytes } from 'node:crypto';
import type { GmAccountSearch, GmAccountStatus, GmAction, GmActionResult, GmAuditView, GmCharacterDetail, GmIdentity, GmMapExport } from '@xj/shared/admin/types';
import type { FactionKey } from '@xj/shared/config/types';
import { CRATE_KEY } from '../asset/assetService';
import { econReport, itemReport } from '../audit/index';
import { lastAuditRun, openAlerts } from '../audit/auditRepo';
import type { Queryable } from '../db/db';
import { inviteDigest, updateAccount } from '../db/repos/accountRepo';
import { hashPassword } from '../auth/passwords';
import { INVITE_TTL_MS } from '../world/initWorld';
import { systemMailOf } from '../social/communications';
import { pilotedShip, shipById, updateShip } from '../db/repos/shipRepo';
import { saveShipState } from '../universe/shipPersistence';
import { jumps } from '@xj/shared/world/route';
import { dist } from '@xj/shared/math/vec3';
import { PLAYER_STATION_ID_BASE } from '@xj/shared/formulas/structure';
import { lockItems } from '../db/repos/itemRepo';
import { addBalance, balanceOf, lockWallets } from '../db/repos/walletRepo';
import type { ItemRow } from '../db/rows';
import type { GameServer } from '../game';
import { notifyOf } from '../notify/index';
import { sensitiveWords, storeSensitiveWord } from '../social/sensitiveText';
import { insertAnnouncement } from '../notify/notifyRepo';
import { dayOf } from '../util/scheduler';
import { MAINTENANCE_MS, saveMaintenance } from './maintenance';
import * as R from './adminRepo';
import { conflict, forbidden, GmError, invalid, missing } from './inputs';
import { leagueAction, leagueList } from './league';
import { GmStarMap } from './starMap';
import { simulationView } from './simulation';

export const GM_SESSION_SECONDS = 8 * 3600;
const PAGE = 50;
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
const validToken = (token: string | undefined): token is string => !!token && /^[a-f0-9]{64}$/.test(token);
const reclaimable = (item: ItemRow) => item.location_type === 'hangar' && item.type_key !== CRATE_KEY;

interface ActionOutcome {
  oneTimeValue?:string;
  result: Record<string, unknown>;
  afterCommit?: () => void | Promise<void>;
}

function targetOf(action: GmAction): { targetKind?: string; targetId?: number } {
  if (action.kind === 'sensitiveWordSet' || action.kind === 'sensitiveWordRemove') return { targetKind: 'sensitiveWord' };
  if ('accountId' in action) return { targetKind: 'account', targetId: action.accountId };
  if (action.kind === 'mapEdit') return { targetKind: action.edit.kind, targetId: action.edit.id };
  if ('leagueId' in action) return { targetKind: 'league', targetId: action.leagueId };
  if ('charId' in action) return { targetKind: 'character', targetId: action.charId };
  return {};
}

export class GmService {
  private readonly maps: GmStarMap;

  constructor(private readonly game: GameServer) { this.maps = new GmStarMap(game.map); }

  async login(email: string, password: string, ip: string): Promise<{ actor: GmIdentity; token: string }> {
    const account = await this.game.auth.checkCredentials(email, password, ip);
    if ('code' in account) throw new GmError(account.code === 'RATE_LIMITED' ? 429 : 401, account.code);
    if (account.role === 'player') return forbidden();
    return this.game.db.tx(async (q) => {
      const actor = await R.activeGm(q, account.id, true);
      if (!actor) return forbidden();
      const token = randomBytes(32).toString('hex');
      const now = Date.now();
      await R.issueSession(q, actor.id, tokenHash(token), now + GM_SESSION_SECONDS * 1000, now);
      await R.writeAudit(q, { actorId: actor.id, action: 'login', at: this.game.now() });
      return { actor, token };
    });
  }

  verify(token: string | undefined): Promise<GmIdentity | null> {
    return validToken(token) ? R.validSession(this.game.db, tokenHash(token), Date.now()) : Promise.resolve(null);
  }

  async logout(actor: GmIdentity | null, token: string | undefined): Promise<void> {
    if (!validToken(token)) return;
    await this.game.db.tx(async (q) => {
      await R.deleteSession(q, tokenHash(token));
      if (actor) await R.writeAudit(q, { actorId: actor.id, action: 'logout', at: this.game.now() });
    });
  }

  private async read<T>(actor: GmIdentity, action: string, params: object, work: (q: Queryable) => T | Promise<T>, targetKind?: string, targetId?: number): Promise<T> {
    return this.game.db.tx(async (q) => {
      const current = await R.activeGm(q, actor.id);
      if (!current || (action === 'mapExport' && current.role !== 'gmAdmin')) return forbidden();
      const result = await work(q);
      await R.writeAudit(q, { actorId: actor.id, action, at: this.game.now(), params, targetKind, targetId });
      return result;
    });
  }

  me(actor: GmIdentity): Promise<GmIdentity> { return this.read(actor, 'sessionRead', {}, () => actor); }

  sensitiveWords(actor: GmIdentity) { return this.read(actor, 'sensitiveWordsRead', {}, sensitiveWords); }

  accounts(actor: GmIdentity, opts: { query: string; before: number | null; accountId: number | null; status: GmAccountStatus | null }): Promise<GmAccountSearch> {
    return this.read(actor, 'accountSearch', opts, async (q) => {
      const rows = await R.accountSearch(q, { ...opts, limit: PAGE + 1 });
      const accounts = rows.slice(0, PAGE);
      return { accounts, nextId: rows.length > PAGE ? accounts.at(-1)?.id : undefined };
    }, opts.accountId == null ? undefined : 'account', opts.accountId ?? undefined);
  }

  character(actor: GmIdentity, charId: number, before: number | null): Promise<GmCharacterDetail> {
    return this.read(actor, 'characterRead', { before }, async (q) => {
      const details = await R.characterDetail(q, charId);
      if (!details) return missing('角色不存在');
      const rows = await R.characterItems(q, charId, before, PAGE + 1);
      const items = rows.slice(0, PAGE).map((r) => ({
        id: r.id, typeKey: r.type_key, name: this.game.pack.names[r.type_key] ?? r.type_key, quantity: r.quantity,
        locationType: r.location_type, locationId: r.location_id, reclaimable: reclaimable(r),
        stationName: r.location_type === 'hangar' ? this.game.map.stations[r.location_id]?.name : undefined,
      }));
      const base = details.character.baseStationId;
      return { ...details, online: !!this.game.sessions.get(charId)?.helloDone, baseStationName: this.game.map.stations[base]?.name ?? `#${base}`,
        items, nextItemId: rows.length > PAGE ? items.at(-1)?.id : undefined };
    }, 'character', charId);
  }

  catalog(actor: GmIdentity, query: string): Promise<{ typeKey: string; name: string }[]> {
    return this.read(actor, 'catalogRead', { query }, () => Object.keys(this.game.pack.items)
      .flatMap((typeKey) => {
        const name = this.game.pack.names[typeKey] ?? typeKey;
        return typeKey.includes(query.toLowerCase()) || name.includes(query) ? [{ typeKey, name }] : [];
      }).slice(0, PAGE));
  }

  audit(actor: GmIdentity, filters: { before: number | null; actorId: number | null; charId: number | null; itemId: number | null; from: number; until: number }): Promise<GmAuditView> {
    return this.read(actor, 'auditRead', filters, async (q) => {
      const first = dayOf(filters.from);
      const last = dayOf(filters.until);
      const [operations, economy, itemEconomy, run, alerts] = await Promise.all([
        R.listAudit(q, { ...filters, limit: PAGE + 1 }), econReport(q, first, last), itemReport(q, first, last), lastAuditRun(q), openAlerts(q, PAGE),
      ]);
      return { operations: operations.slice(0, PAGE), nextId: operations.length > PAGE ? operations[PAGE - 1].id : undefined,
        economy, itemEconomy, latestCheck: run ? { id: run.id, at: run.at, ok: run.ok, alerts: run.details.alerts } : null, alerts };
    });
  }

  simulation(actor: GmIdentity, filters: { faction: FactionKey | null; from: number; until: number }) {
    return this.read(actor, 'simulationRead', filters, (q) => simulationView(q, filters));
  }

  map(actor: GmIdentity) { return this.read(actor, 'mapRead', {}, (q) => this.maps.view(q)); }

  exportMap(actor: GmIdentity, baseVersion: string, revision: number): Promise<GmMapExport> {
    return this.read(actor, 'mapExport', { baseVersion, revision }, (q) => this.maps.export(q, baseVersion, revision));
  }

  leagues(actor: GmIdentity, before: number | null) {
    return this.read(actor, 'leagueRead', { before }, (q) => leagueList(q, before, 20));
  }

  async invites(actor:GmIdentity){
    return this.read(actor,'inviteRead',{},q=>q.query<{id:number;expires:number;used:boolean}>(
      'select id,expires_at as expires,used_by is not null as used from invite_code order by id desc limit 100'));
  }

  async action(actor: GmIdentity, action: GmAction, requestKey: string): Promise<GmActionResult> {
    const entry = { actorId: actor.id, action: action.kind, at: this.game.now(), params: action, ...targetOf(action) };
    let done: ActionOutcome & { auditId: number };
    try {
      done = await this.game.db.tx(async (q) => {
        if ('accountId' in action) await q.query('select id from account where id in ($1, $2) order by id for update', [actor.id, action.accountId]);
        if ((await R.activeGm(q, actor.id, true))?.role !== 'gmAdmin') return forbidden();
        const auditId = await R.writeAudit(q, { ...entry, requestKey });
        if (auditId == null) {
          const existing = await R.previousAction(q, actor.id, requestKey, action);
          if (!existing) return conflict('该请求编号已用于其他操作');
          return { auditId: existing.id, result: existing.result };
        }
        const outcome = await this.perform(q, actor, action, auditId, entry.at);
        await R.finishAudit(q, auditId, outcome.result);
        return { auditId, ...outcome };
      });
    } catch (error) {
      if (error instanceof GmError) {
        await this.game.db.tx(async (q) => {
          const id = await R.writeAudit(q, entry);
          if (id != null) await R.finishAudit(q, id, { error: error.code, detail: error.detail });
        });
      }
      throw error;
    }
    try { await done.afterCommit?.(); }
    catch (error) { this.game.log(`GM 操作 ${done.auditId} 的推送出错：${(error as Error).message}`); }
    return { auditId: done.auditId, result: done.result,...(done.oneTimeValue?{oneTimeValue:done.oneTimeValue}:{}) };
  }

  private async perform(q: Queryable, actor: GmIdentity, action: GmAction, auditId: number, now: number): Promise<ActionOutcome> {
    switch (action.kind) {
      case 'sensitiveWordSet':
      case 'sensitiveWordRemove': {
        await storeSensitiveWord(q, action.word, action.kind === 'sensitiveWordRemove', now);
        return { result: { word: action.word } };
      }
      case 'currency': {
        if (!await R.lockCharacter(q, action.charId)) return missing('角色不存在');
        await lockWallets(q, [{ ownerType: 'character', ownerId: action.charId }]);
        const before = await balanceOf(q, 'character', action.charId);
        if (!Number.isSafeInteger(before + action.amount)) return invalid('变更后的余额超出游戏币范围');
        const balance = await addBalance(q, 'character', action.charId, action.amount, 'F10', { type: 'gmAudit', id: auditId }, now);
        if (balance == null) throw new GmError(409, 'NOT_ENOUGH_MONEY');
        return { result: { before, balance }, afterCommit: () => this.game.push(action.charId, ['wallet']) };
      }
      case 'grant': {
        const character = await R.lockCharacter(q, action.charId);
        if (!character) return missing('角色不存在');
        if (!Object.hasOwn(this.game.pack.items, action.typeKey) || action.typeKey === CRATE_KEY) return invalid('物品类型不可发放');
        if (!this.game.assets.stackable(action.typeKey) && action.quantity > 100) return invalid('单次最多发放 100 件不可堆叠物品');
        const stationId = character.clone_base_station_id;
        const itemId = await this.game.assets.grantIn(q, action.charId, action.typeKey, action.quantity, stationId, 'GM');
        return { result: { itemId, stationId, quantity: action.quantity }, afterCommit: () => this.game.push(action.charId, ['inventory']) };
      }
      case 'reclaim': {
        if (!await R.lockCharacter(q, action.charId)) return missing('角色不存在');
        const [item] = await lockItems(q, [action.itemId]);
        if (!item || item.owner_type !== 'character' || item.owner_id !== action.charId || !reclaimable(item)) return invalid('请选择角色机库中的物品');
        if (item.quantity < action.quantity) return invalid('回收数量超过该堆物品');
        await this.game.assets.takeFrom(q, item, action.quantity, 'GM', null, { type: 'gmAudit', id: auditId });
        return { result: { itemId: item.id, typeKey: item.type_key, remaining: item.quantity - action.quantity }, afterCommit: () => this.game.push(action.charId, ['inventory']) };
      }
      case 'ban': {
        if (actor.id === action.accountId) return invalid('不能封禁当前登录账号');
        const target = await R.lockBanTarget(q, action.accountId);
        if (!target) return missing('账号不存在');
        if (target.status !== 'active' && target.status !== 'banned') return invalid('账号状态不支持封禁或解封');
        const status = action.banned ? 'banned' : 'active';
        if (target.status !== status) await updateAccount(q, action.accountId, { status });
        if (action.banned) await R.revokeSessions(q, action.accountId);
        return { result: { before: target.status, status }, afterCommit: () => {
          if (!action.banned) return;
          this.game.auth.revokeAccountTickets(action.accountId);
          if (target.char_id == null) return;
          const session = this.game.sessions.get(target.char_id);
          if (session) {
            session.closed = true;
            session.ws.close(4003, 'banned');
          }
        } };
      }
      case 'activate': case 'resetPassword': {
        const target=await R.lockBanTarget(q,action.accountId);
        if(!target)return missing('账号不存在');
        if(action.kind==='activate'){
          if(target.status!=='pending')return invalid('账号当前没有等待激活');
          await updateAccount(q,action.accountId,{status:'active'});
          return {result:{status:'active'}};
        }
        const password=randomBytes(18).toString('base64url');
        await updateAccount(q,action.accountId,{password_hash:await hashPassword(password),locked_until:null,failed_logins:0});
        await R.revokeSessions(q,action.accountId);
        return {result:{reset:true},oneTimeValue:password,afterCommit:()=>{
          this.game.auth.revokeAccountTickets(action.accountId);
          if(target.char_id!=null)this.game.sessions.get(target.char_id)?.ws.close(4006,'password changed');
        }};
      }
      case 'issueInvite': {
        const code=randomBytes(15).toString('base64url');
        const [row]=await q.query<{id:number}>(`insert into invite_code(code,created_by,expires_at,created_at) values($1,$2,$3,$4) returning id`,
          [inviteDigest(code),actor.id,now+INVITE_TTL_MS,now]);
        return {result:{inviteId:row.id,expiresAt:now+INVITE_TTL_MS},oneTimeValue:code};
      }
      case 'backup': return {result:{status:'queued'}};
      case 'systemMail': {
        const mail=systemMailOf(this.game);
        const {delivery,full}=await mail.systemMail(q,action.title,action.text,now);
        return {result:{id:delivery.id,recipients:delivery.recipients.length,full},afterCommit:()=>mail.publish(delivery)};
      }
      case 'revokeInvite': {
        const canceled=await q.query('update invite_code set expires_at=$1 where id=$2 and used_by is null and expires_at>$1 returning id',[now,action.inviteId]);
        if(!canceled.length)return invalid('邀请码已使用、已过期或不存在');
        return {result:{revoked:true}};
      }
      case 'renameCharacter': {
        const name=action.name;
        if(!this.game.characters.nameAllowed(name))return invalid('该角色名不可用');
        const locked=await R.lockCharacter(q,action.charId);
        if(!locked)return missing('角色不存在');
        if((await q.query('select id from character where name=$1 and id<>$2',[name,action.charId])).length)return conflict('角色名已使用');
        await q.query('update character set name=$1,updated_at=$3 where id=$2',[name,action.charId,now]);
        return {result:{name},afterCommit:()=>{this.game.sessions.get(action.charId)?.ws.close(4006,'character renamed');}};
      }
      case 'rescueShip': {
        const character=await R.lockCharacter(q,action.charId);
        const active=character&&await pilotedShip(q,action.charId);
        const ship=active&&await shipById(q,active.id,true);
        if(!ship||ship.pilot_character_id!==action.charId)return missing('没有可转移的座舰');
        if(ship.station_id!=null&&ship.space_state==='docked')return {result:{stationId:ship.station_id,shipId:ship.id}};
        const located=this.game.universe.locate(ship.id);
        const from=located?.sys.layout.systemId??ship.system_id;
        const pos=located?.ship.pos??{x:ship.pos_x??0,y:ship.pos_y??0,z:ship.pos_z??0};
        const all=Object.values(this.game.map.stations).filter(s=>s.id<PLAYER_STATION_ID_BASE);
        const local=all.filter(s=>s.systemId===from).sort((a,b)=>dist(a.pos,pos)-dist(b.pos,pos));
        const station=local[0]??(from!=null&&this.game.map.systems[from]?all.map(s=>({s,hops:jumps(this.game.map,from,s.systemId)}))
          .filter(v=>Number.isFinite(v.hops)).sort((a,b)=>a.hops-b.hops||a.s.id-b.s.id)[0]?.s:undefined)??this.game.map.stations[character!.clone_base_station_id];
        if(!station)return missing('找不到可停靠的空间站');
        if(located)await saveShipState(q,located.sys.layout.systemId,located.ship);
        await updateShip(q,ship.id,{space_state:'docked',station_id:station.id,system_id:station.systemId,linger_until:null,self_destruct_at:null});
        return {result:{stationId:station.id,shipId:ship.id},afterCommit:async()=>{
          this.game.autopilot.onManualMove(action.charId);
          await this.game.handleTransit(station.systemId,{kind:'dock',shipId:ship.id,stationStaticId:station.id});
        }};
      }
      case 'announce': {
        const rows = await insertAnnouncement(q, { title: action.title, text: action.text, level: action.level, auditId, at: now });
        return { result: { recipients: rows.length }, afterCommit: () => notifyOf(this.game).publishAnnouncements(rows) };
      }
      case 'maintenance': {
        const endAt=action.cancel?0:now+10*60_000+MAINTENANCE_MS;
        await saveMaintenance(q,endAt);
        return {result:{startAt:endAt?endAt-MAINTENANCE_MS:0,endAt},afterCommit:()=>this.game.maintenance.update(endAt)};
      }
      case 'mapEdit': return { result: { revision: await this.maps.edit(q, action.edit, action.baseVersion, action.revision, now) } };
      default: return { result: await leagueAction(q, action, now) };
    }
  }
}
