import type { ResourceAccessView } from '@xj/shared/exploration/types';
import { resourceTemplateKind } from '@xj/shared/resource/templates';
import type { Fail } from '@xj/shared/protocol/errors';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { controlOf } from '../territory/control';

interface Claim { fief_id: number; corp_id: number; guests: number[] }
interface Lord { id: number; holder_id: number; holder_type: 'corp' | 'noble' }
interface Context { signalId: number; systemId: number; siteKey: string }

/** 星系直属军团的团长可保留富矿和冰带。管辖权变化后历史授权立即失效。 */
export class ResourceRights {
  constructor(private readonly game: GameServer) {}

  private async lordOf(q: Queryable, systemId: number): Promise<Lord | null> {
    const system = this.game.map.systems[systemId];
    if (!system) return null;
    const [lord] = await q.query<Lord>(`select id,holder_id,holder_type from fief where faction_key=$3 and holder_type is not null
      and ((kind='system' and target_id=$1) or (kind='region' and target_id=$2)) order by (kind='system') desc limit 1`,
    [systemId, system.regionId, controlOf(this.game).systemController(systemId)]);
    return lord ?? null;
  }

  private async claimOf(q: Queryable, signalId: number, systemId: number): Promise<Claim | null> {
    const [claim] = await q.query<Claim>('select fief_id,corp_id,guests from resource_reservation where signal_id=$1', [signalId]);
    if (!claim) return null;
    const lord = await this.lordOf(q, systemId);
    if (lord?.holder_type !== 'corp' || lord.id !== claim.fief_id || lord.holder_id !== claim.corp_id) return null;
    return claim;
  }

  private async canManage(q: Queryable, lord: Lord | null, charId: number): Promise<boolean> {
    if (lord?.holder_type !== 'corp') return false;
    const [corp] = await q.query('select id from corp where id=$1 and leader_id=$2 and disbanded_at is null', [lord.holder_id, charId]);
    return corp != null;
  }

  private async permits(q: Queryable, claim: Claim, charId: number): Promise<boolean> {
    if (claim.guests.some((id) => Number(id) === charId)) return true;
    const [member] = await q.query('select 1 from corp_member where corp_id=$1 and character_id=$2', [claim.corp_id, charId]);
    return member != null;
  }

  private eligible(context: Context): boolean {
    const catalog = this.game.pack.resourceCatalog;
    if (!catalog || !this.game.map.systems[context.systemId]) return false;
    const kind = resourceTemplateKind(context.siteKey);
    const band = controlOf(this.game).securityInfo(context.systemId).band;
    return kind === 'ice' || kind === 'ore' && catalog.richOre.regions.includes(band);
  }

  async allowed(q: Queryable, systemId: number, signalId: number, charId: number): Promise<boolean> {
    const claim = await this.claimOf(q, signalId, systemId);
    return !claim || this.permits(q, claim, charId);
  }

  async view(charId: number, context: Context): Promise<ResourceAccessView | undefined> {
    if (!this.eligible(context)) return undefined;
    const q = this.game.db;
    const claim = await this.claimOf(q, context.signalId, context.systemId);
    const canManage = await this.canManage(q, await this.lordOf(q, context.systemId), charId);
    if (!claim && !canManage) return undefined;
    const guestNames = claim && canManage ? (await q.query<{ name: string }>(
      'select name from character where id=any($1::bigint[]) order by name', [claim.guests.map(Number)],
    )).map((row) => row.name) : undefined;
    return { reserved: claim != null, canManage, allowed: !claim || await this.permits(q, claim, charId), guestNames };
  }

  async set(charId: number, context: Context, reserved: boolean, guests: readonly string[]): Promise<ResourceAccessView | Fail> {
    if (!this.eligible(context)) return { code: 'INVALID_INPUT', params: { reason: 'notReservable' } };
    const result = await this.game.db.tx(async (q) => {
      const [signal] = await q.query(`select id from signal where id=$1 and system_id=$2 and site_key=$3 and kind='resource'
        and expires_at>$4 and owner_character_id is null for update`, [context.signalId, context.systemId, context.siteKey, this.game.now()]);
      if (!signal) return { code: 'INVALID_INPUT', params: { reason: 'signalExpired' } } as const;
      const lord = await this.lordOf(q, context.systemId);
      if (!lord || !(await this.canManage(q, lord, charId))) return { code: 'NO_PERMISSION', params: { reason: 'resourceLord' } } as const;
      if (!reserved) {
        await q.query('delete from resource_reservation where signal_id=$1', [context.signalId]);
        return null;
      }
      const names = [...new Set(guests.map((name) => name.trim()).filter(Boolean))];
      const people = names.length ? await q.query<{ id: number }>('select id from character where name=any($1::text[]) order by id', [names]) : [];
      if (people.length !== names.length) return { code: 'INVALID_INPUT', params: { reason: 'unknownResourceGuest' } } as const;
      await q.query(`insert into resource_reservation(signal_id,fief_id,corp_id,guests,updated_at) values($1,$2,$3,$4,$5)
        on conflict (signal_id) do update set fief_id=excluded.fief_id,corp_id=excluded.corp_id,guests=excluded.guests,updated_at=excluded.updated_at`,
      [context.signalId, lord.id, lord.holder_id, people.map((person) => person.id), this.game.now()]);
      return null;
    });
    return result ?? await this.view(charId, context) ?? { reserved: false, canManage: false, allowed: true };
  }
}
