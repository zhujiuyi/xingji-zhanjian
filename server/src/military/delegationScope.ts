import type { DelegationOrganization, DelegationPermission } from '@xj/shared/military/types';
import { corpOf } from '../corp/index';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { controlOf } from '../territory/control';
import { territoryOf } from '../territory/index';
import type { DelegationRow } from './delegationRepo';
import type { FleetRow } from './fleetRepo';
import { factionRoleOf } from './supplyService';

interface Authority { id: number; permissions: ReadonlySet<DelegationPermission> }

export async function organizationAuthority(game: GameServer, q: Queryable, charId: number, kind: DelegationOrganization): Promise<Authority | null> {
  const permissions = new Set<DelegationPermission>(['vision', 'viewPlans']);
  if (kind === 'corp') {
    const mine = await corpOf(game).myView(q, charId, game.now());
    if (!mine.corp || mine.corp.disbandAt != null || !mine.myPermissions.includes('diplo.grant')) return null;
    if (mine.myPermissions.includes('fleet.command')) {
      permissions.add('defense'); permissions.add('attack'); permissions.add('editPlans'); permissions.add('realtime');
    }
    if (mine.myPermissions.includes('structure.manage')) permissions.add('structure');
    if (mine.myPermissions.includes('fleet.build')) permissions.add('recruit');
    return { id: mine.corp.id, permissions };
  }
  const role = await factionRoleOf(game, q, charId);
  if (!role || (!role.leader && !role.posts.includes('military'))) return null;
  permissions.add('defense'); permissions.add('attack'); permissions.add('editPlans'); permissions.add('structure'); permissions.add('recruit'); permissions.add('realtime');
  return { id: role.factionId, permissions };
}

type FleetLocation = Pick<FleetRow, 'id' | 'owner_id' | 'owner_type' | 'quota_corp_id' | 'orders' | 'system_id'>;

export function coversFleet(grant: Pick<DelegationRow, 'org_type' | 'org_id' | 'grantor_id' | 'fleet_ids' | 'scope_system_id' | 'scope_planet_id'>, fleet: FleetLocation): boolean {
  if (grant.fleet_ids.length && !grant.fleet_ids.includes(fleet.id)) return false;
  if (grant.scope_system_id != null && fleet.system_id !== grant.scope_system_id) return false;
  if (grant.scope_planet_id != null && fleet.orders[0]?.planetId !== grant.scope_planet_id) return false;
  if (grant.org_type === 'corp') return fleet.owner_type === 'playerFaction' && fleet.quota_corp_id === grant.org_id;
  if (grant.org_type === 'playerFaction') return fleet.owner_type === 'playerFaction' && fleet.owner_id === -Number(grant.org_id) && fleet.quota_corp_id == null;
  return fleet.owner_type === 'character' && fleet.owner_id === grant.grantor_id;
}

export function coversPlace(grant: Pick<DelegationRow, 'scope_system_id' | 'scope_planet_id' | 'fleet_ids'>, systemId: number, planetId?: number): boolean {
  return !grant.fleet_ids.length
    && (grant.scope_system_id == null || grant.scope_system_id === systemId)
    && (grant.scope_planet_id == null || grant.scope_planet_id === planetId);
}

export async function organizationOwnsPlanet(game: GameServer, q: Queryable, kind: DelegationOrganization, id: number, planetId: number): Promise<boolean> {
  if (kind === 'playerFaction') return controlOf(game).planetController(planetId) === `pf:${id}`;
  const direct = await territoryOf(game).fiefs.directHolderOfPlanet(q, planetId);
  return direct?.holder.type === 'corp' && direct.holder.id === id;
}
