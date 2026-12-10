import type { AllianceWarActionRequest } from '@xj/shared/alliance/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { alliancePartyKey, corpPartyKey, type OrganizationPeaceOffer, type OrganizationWarParty } from '@xj/shared/war/types';
import { bail } from '../asset/assetService';
import { corpById } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { warOf } from '../war/index';
import * as R from './repo';

const isId = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

/** 联盟作为单一参战方。宣战、续期的费用记在联盟金库。 */
export class AllianceWars {
  constructor(private readonly game: GameServer) {}

  action(charId: number, req: AllianceWarActionRequest): Promise<Fail | { warId: number; startsAt?: number; expiresAt?: number | null } | { offers: OrganizationPeaceOffer[] }> {
    const { corpWar, diplomacy } = warOf(this.game);
    return diplomacy.op(charId, async (q, fx, now) => {
      const mine = await R.activeScope(q, charId, now, true);
      if (!mine || mine.leaderId !== charId) return bail('NO_PERMISSION', { reason: 'allianceLeaderOnly' });
      const attacker = alliancePartyKey(mine.id);
      if (req?.action === 'listPeace' || req?.action === 'offerPeace' || req?.action === 'respondPeace') return corpWar.peace(q, fx, attacker, req, now);
      if (req?.action === 'declare') {
        const defender = await this.defender(q, mine.id, req, now);
        return corpWar.declareOrganization(q, fx, attacker, defender, now);
      }
      if (!isId(req?.warId)) return bail('INVALID_INPUT', { field: 'warId' });
      if (req.action === 'cancel') return corpWar.cancelOrganization(q, fx, attacker, req.warId, now);
      if (req.action === 'renew') return corpWar.renewOrganization(q, fx, attacker, req.warId, now);
      return bail('INVALID_INPUT', { field: 'action' });
    });
  }

  private async defender(q: Queryable, allianceId: number, req: Extract<AllianceWarActionRequest, { action: 'declare' }>, now: number): Promise<OrganizationWarParty> {
    if (!isId(req.targetId)) return bail('INVALID_INPUT', { field: 'targetId' });
    if (req.targetType === 'alliance') {
      const a = await R.byId(q, req.targetId, true);
      if (a?.status !== 'active' || a.id === allianceId) return bail('ILLEGAL_TARGET', { reason: 'allianceUnavailable' });
      return alliancePartyKey(a.id);
    }
    if (req.targetType === 'corp') {
      const c = await corpById(q, req.targetId, true);
      // 已解散（corpById 已滤掉）或正在解散倒计时的军团不能被宣战，免得白付宣战费
      if (!c || c.disbanded_at != null || c.disband_at != null) return bail('ILLEGAL_TARGET', { reason: 'corpUnavailable' });
      const membership = await R.membership(q, c.id);
      if (membership?.id === allianceId && (membership.exit_at == null || membership.exit_at > now)) {
        return bail('ILLEGAL_TARGET', { reason: 'alliedCorp' });
      }
      return corpPartyKey(c.id);
    }
    return bail('INVALID_INPUT', { field: 'targetType' });
  }
}
