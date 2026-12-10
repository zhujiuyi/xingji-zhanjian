import { JUMP_BRIDGE_RANGE_LY, systemDistance } from '@xj/shared/capital/travel';
import type { JumpBridgeLink, JumpStructureView } from '@xj/shared/capital/types';
import { playerFactionIdOf } from '@xj/shared/nation/types';
import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { structuresOf, structurePermsOf } from '../structure/index';
import { lockRow, rowEx, type StructureRowEx } from '../structure/repo';
import { territoryOf } from '../territory/index';
import { controlOf } from '../territory/control';
import { bridgePairs, jumpSettings, replacePair, type JumpSettings } from './repo';

export type JumpStructure = StructureRowEx & { type_key: 'jumpBridge' | 'beaconTower' };

export interface JumpActor {
  charId: number | null;
  corpId: number | null;
  faction: string | null;
  manage: boolean;
}

export interface BridgeBase {
  left: JumpStructure;
  right: JumpStructure;
  a: JumpSettings | undefined;
  b: JumpSettings | undefined;
  leftOnline: boolean;
  rightOnline: boolean;
}

export interface JumpLink {
  from: JumpStructure;
  to: JumpStructure;
  settings: JumpSettings | undefined;
  view: JumpBridgeLink;
}

function isJumpStructure(r: StructureRowEx | null): r is JumpStructure {
  return r?.type_key === 'beaconTower' || r?.type_key === 'jumpBridge';
}

export class JumpStructures {
  sameAlliance: (q: Queryable, corpA: number, corpB: number) => Promise<boolean> = async () => false;

  constructor(private readonly game: GameServer) {}

  async actor(q: Queryable, charId: number): Promise<JumpActor> {
    const perm = await structurePermsOf(q, charId);
    const faction = perm?.faction ?? await factionOf(this.game).loyaltyOf(charId, q);
    return { charId, corpId: perm?.corpId ?? null, faction, manage: perm?.manage ?? false };
  }

  async friendly(q: Queryable, ownerCorpId: number, actor: JumpActor): Promise<boolean> {
    const [tag] = await q.query(
      `select 1 from contact where owner_type = 'corp' and owner_id = $1 and tag = 'friendly'
       and ((target_type = 'character' and target_id = $2) or (target_type = 'corp' and target_id = $3)
         or (target_type = 'playerFaction' and target_id = $4)) limit 1`,
      [ownerCorpId, actor.charId, actor.corpId, playerFactionIdOf(actor.faction)],
    );
    return !!tag;
  }

  async sameOrganization(q: Queryable, a: Pick<JumpStructure, 'owner_corp_id' | 'corp_faction'>, b: Pick<JumpStructure, 'owner_corp_id' | 'corp_faction'>): Promise<boolean> {
    return a.owner_corp_id === b.owner_corp_id
      || (playerFactionIdOf(a.corp_faction) != null && a.corp_faction === b.corp_faction)
      || await this.sameAlliance(q, a.owner_corp_id, b.owner_corp_id);
  }

  async canUse(q: Queryable, r: JumpStructure, settings: JumpSettings | undefined, actor: JumpActor): Promise<boolean> {
    if (actor.corpId === r.owner_corp_id) return true;
    if (!settings) return false;
    switch (settings.access) {
      case 'organization':
        return (playerFactionIdOf(actor.faction) != null && actor.faction === r.corp_faction)
          || (actor.corpId != null && await this.sameAlliance(q, r.owner_corp_id, actor.corpId));
      case 'authorized':
        return (actor.corpId != null && settings.authorized_corps.includes(actor.corpId))
          || (actor.charId != null && settings.authorized_characters.includes(actor.charId));
      case 'friendly':
        return this.friendly(q, r.owner_corp_id, actor);
      default:
        return false;
    }
  }

  /** 首府星球决定星系控制权。军团封地和玩家势力直辖均可维持跳跃建筑。 */
  async controls(q: Queryable, r: Pick<JumpStructure, 'system_id' | 'owner_corp_id' | 'corp_faction'>): Promise<boolean> {
    const system = this.game.map.systems[r.system_id];
    if (!system || controlOf(this.game).securityInfo(system.id).band === 'high') return false;
    if (playerFactionIdOf(r.corp_faction) != null && controlOf(this.game).systemController(system.id) === r.corp_faction) return true;
    const holder = await territoryOf(this.game).fiefs.directHolderOfPlanet(q, system.capitalPlanetId);
    return holder?.holder.type === 'corp' && holder.holder.id === r.owner_corp_id;
  }

  async onDeploy(q: Queryable, systemId: number, corpId: number, faction: string): Promise<void> {
    if (!(await this.controls(q, { system_id: systemId, owner_corp_id: corpId, corp_faction: faction }))) {
      bail('NO_PERMISSION', { reason: 'jumpSystemControl' });
    }
  }

  async online(q: Queryable, r: JumpStructure): Promise<boolean> {
    if (r.state !== 'online' || r.fuel <= 0 || !(await this.controls(q, r))) return false;
    const live = this.game.universe.systems.get(r.system_id);
    return !live?.structures.get(live, r.id)?.destroyed;
  }

  rows(): JumpStructure[] {
    return [...structuresOf(this.game).cache.values()].filter(isJumpStructure);
  }

  async load(q: Queryable, id: number): Promise<JumpStructure | null> {
    const row = await rowEx(q, id);
    return isJumpStructure(row) ? row : null;
  }

  async lock(q: Queryable, ids: number[]): Promise<void> {
    for (const id of [...new Set(ids)].sort((a, b) => a - b)) await lockRow(q, id);
  }

  async manager(q: Queryable, charId: number, id: number, fuel = false): Promise<JumpStructure> {
    const perms = await structurePermsOf(q, charId);
    const row = await this.load(q, id);
    if (!perms || !(fuel ? perms.fuel : perms.manage) || !row || perms.corpId !== row.owner_corp_id) return bail('NO_PERMISSION');
    return row;
  }

  async pair(q: Queryable, charId: number, from: number, to: number | null): Promise<void> {
    await this.lock(q, to == null ? [from] : [from, to]);
    const source = await this.manager(q, charId, from);
    if (source.type_key !== 'jumpBridge') return bail('INVALID_INPUT', { reason: 'jumpBridge' });
    if (to != null) {
      const target = await this.load(q, to);
      if (target?.type_key !== 'jumpBridge' || source.system_id === target.system_id) return bail('INVALID_INPUT', { reason: 'jumpBridge' });
      if (!(await this.controls(q, source)) || !(await this.controls(q, target)) || !(await this.sameOrganization(q, source, target))) {
        return bail('NO_PERMISSION', { reason: 'jumpSystemControl' });
      }
      const distance = systemDistance(this.game.map, source.system_id, target.system_id);
      if (distance > JUMP_BRIDGE_RANGE_LY) return bail('OUT_OF_RANGE', { distance, required: JUMP_BRIDGE_RANGE_LY });
    }
    if (!(await replacePair(q, from, to))) bail('INVALID_INPUT', { reason: 'bridgeAlreadyPaired' });
  }

  async view(q: Queryable, r: JumpStructure, settings: JumpSettings | undefined, actor: JumpActor): Promise<JumpStructureView> {
    return this.viewOf(r, settings, actor, await this.online(q, r));
  }

  private viewOf(r: JumpStructure, settings: JumpSettings | undefined, actor: JumpActor, online: boolean): JumpStructureView {
    const canManage = actor.manage && actor.corpId === r.owner_corp_id;
    return {
      id: r.id, kind: r.type_key, name: r.settings.name || this.game.pack.names[r.type_key],
      systemId: r.system_id, ownerCorpId: r.owner_corp_id, canManage,
      access: settings?.access ?? 'corp', fuel: settings?.deuterium ?? 0, toll: settings?.toll ?? 0,
      authorizedCorps: canManage ? settings?.authorized_corps ?? [] : [],
      authorizedCharacters: canManage ? settings?.authorized_characters ?? [] : [],
      online,
    };
  }

  /** 与使用者无关的跳跃桥配对（同一组织、两端已加载），附设置和在线状态。战略推进时每轮算一次复用。 */
  async bridgeBase(q: Queryable, sourceId?: number): Promise<BridgeBase[]> {
    const out: BridgeBase[] = [];
    const settings = await jumpSettings(q);
    for (const pair of await bridgePairs(q)) {
      if (sourceId != null && pair.first_id !== sourceId && pair.second_id !== sourceId) continue;
      const left = await this.load(q, pair.first_id);
      const right = await this.load(q, pair.second_id);
      if (!left || !right || !(await this.sameOrganization(q, left, right))) continue;
      out.push({ left, right, a: settings.get(left.id), b: settings.get(right.id), leftOnline: await this.online(q, left), rightOnline: await this.online(q, right) });
    }
    return out;
  }

  async links(q: Queryable, actor: JumpActor, sourceId?: number, base?: readonly BridgeBase[]): Promise<JumpLink[]> {
    const links: JumpLink[] = [];
    for (const { left, right, a, b, leftOnline, rightOnline } of base ?? await this.bridgeBase(q, sourceId)) {
      if (sourceId != null && left.id !== sourceId && right.id !== sourceId) continue;
      const av = this.viewOf(left, a, actor, leftOnline);
      const bv = this.viewOf(right, b, actor, rightOnline);
      const both = await this.canUse(q, left, a, actor) && await this.canUse(q, right, b, actor);
      if (!both && !av.canManage && !bv.canManage) continue;
      const distanceLy = systemDistance(this.game.map, left.system_id, right.system_id);
      const canCross = both && av.online && bv.online && distanceLy <= JUMP_BRIDGE_RANGE_LY;
      links.push(
        { from: left, to: right, settings: a, view: { from: av, to: bv, distanceLy, canCross: canCross && av.fuel > 0 } },
        { from: right, to: left, settings: b, view: { from: bv, to: av, distanceLy, canCross: canCross && bv.fuel > 0 } },
      );
    }
    return links;
  }

  async bridgeAlreadyBuilt(q: Queryable, systemId: number): Promise<boolean> {
    const capitalPlanet = this.game.map.systems[systemId].capitalPlanetId;
    await q.query('select planet_id from planet_state where planet_id = $1 for update', [capitalPlanet]);
    const [r] = await q.query("select 1 from structure where system_id = $1 and type_key = 'jumpBridge'", [systemId]);
    return !!r;
  }
}
