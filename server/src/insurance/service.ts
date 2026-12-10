import {
  INSURANCE_TIERS,
  type InsuranceBuyRequest,
  type InsuranceConfig,
  type InsurancePolicyView,
  type InsuranceQuote,
  type InsuranceView,
  type InsuredShipLossCause,
} from '@xj/shared/insurance/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { shipById, shipsOfOwner } from '../db/repos/shipRepo';
import { addBalance } from '../db/repos/walletRepo';
import type { ShipRow } from '../db/rows';
import { standingServiceAllowed } from '../faction/standingPolicy';
import type { GameServer } from '../game';
import { activePolicies, closePolicy, createPolicy, lockOpenPolicy, policyView } from './repo';

export interface InsuranceSettlement {
  policyId: number;
  characterId: number;
  amount: number;
}

export class InsuranceService {
  constructor(private readonly game: GameServer, private readonly config: InsuranceConfig) {}

  private async requireInsuranceAt(q: Queryable, charId: number, stationId: number): Promise<void> {
    const station = this.game.map.stations[stationId];
    if (!station || !this.game.pack.stations[station.stationType]?.services.includes('insurance')) {
      bail('INVALID_INPUT', { reason: 'noInsuranceService' });
    }
    if (!await standingServiceAllowed(this.game, q, charId, stationId)) bail('NO_PERMISSION', { reason: 'standingStationService' });
  }

  private insurablePrice(ship: ShipRow): number | null {
    const type = this.game.pack.ships[ship.type_key];
    if (!type || ship.bound || type.bound || type.class === 'capsule' || type.basePrice <= 0) return null;
    return type.basePrice;
  }

  private quote(basePrice: number, tier: InsuranceQuote['tier']): InsuranceQuote {
    const rates = this.config.tiers[tier];
    return { tier, premium: Math.ceil(basePrice * rates.premiumRate), payout: Math.floor(basePrice * rates.payoutRate) };
  }

  query(charId: number): Promise<InsuranceView | Fail> {
    return this.game.assets.runOp(charId, async (q, stationId) => {
      await this.requireInsuranceAt(q, charId, stationId);
      const policies = new Map((await activePolicies(q, charId, this.game.now())).map((policy) => [policy.ship_id, policy]));
      const ships = (await shipsOfOwner(q, charId)).flatMap((ship) => {
        const basePrice = this.insurablePrice(ship);
        if (ship.station_id !== stationId || basePrice == null) return [];
        const policy = policies.get(ship.id);
        return [{
          shipId: ship.id,
          typeKey: ship.type_key,
          name: ship.name,
          basePrice,
          policy: policy ? policyView(policy) : null,
          quotes: INSURANCE_TIERS.map((tier) => this.quote(basePrice, tier)),
        }];
      });
      return { stationId, ships, termS: this.config.termS };
    });
  }

  async buy(charId: number, request: InsuranceBuyRequest): Promise<InsurancePolicyView | Fail> {
    const { shipId, tier } = request;
    if (!Number.isSafeInteger(shipId) || shipId < 1 || !INSURANCE_TIERS.includes(tier)) return { code: 'INVALID_INPUT' };
    const result = await this.game.assets.runOp(charId, async (q, stationId) => {
      await this.requireInsuranceAt(q, charId, stationId);
      const ship = await shipById(q, shipId, true);
      if (!ship || ship.owner_character_id !== charId) return bail('NO_PERMISSION');
      if (ship.station_id !== stationId) return bail('NOT_DOCKED', { reason: 'otherStation' });
      const base = this.insurablePrice(ship);
      if (base == null) return bail('INVALID_INPUT', { reason: 'uninsurableShip' });
      const now = this.game.now();
      const before = await lockOpenPolicy(q, shipId);
      if (before && before.character_id === charId && before.expires_at > now) {
        return bail('ALREADY_TAKEN', { reason: 'insuranceActive', until: before.expires_at });
      }
      if (before) await closePolicy(q, before.id, before.expires_at <= now ? 'expired' : 'transfer', now);
      const { premium, payout } = this.quote(base, tier);
      const policy = await createPolicy(q, {
        ship_id: shipId,
        character_id: charId,
        tier,
        base_price: base,
        premium,
        payout,
        starts_at: now,
        expires_at: now + this.config.termS * 1000,
      });
      const balance = await addBalance(q, 'character', charId, -premium, 'S08', { type: 'insurance', id: policy.id }, now);
      if (balance == null) return bail('NOT_ENOUGH_MONEY', { needed: premium });
      return policyView(policy);
    });
    if (!('code' in result)) this.game.push(charId, ['wallet', 'ships']);
    return result;
  }

  /** 与击毁同一事务。由调用方先锁定原舰船行；保单关闭后重放不会重复赔付。 */
  async settleLoss(q: Queryable, ship: Pick<ShipRow, 'id' | 'owner_character_id'>, cause: InsuredShipLossCause, now: number): Promise<InsuranceSettlement | null> {
    const policy = await lockOpenPolicy(q, ship.id);
    if (!policy) return null;
    const expired = policy.expires_at <= now;
    const matches = policy.character_id === ship.owner_character_id;
    const paid = !expired && matches && cause === 'combat';
    await closePolicy(q, policy.id, expired ? 'expired' : !matches ? 'transfer' : paid ? 'paid' : 'excluded', now);
    if (!paid) return null;
    await addBalance(q, 'character', policy.character_id, policy.payout, 'F05', { type: 'insurance', id: policy.id }, now);
    return { policyId: policy.id, characterId: policy.character_id, amount: policy.payout };
  }

  /** 舰船转让或打包删除时，与资产变更使用同一事务。 */
  async cancelForTransfer(q: Queryable, shipId: number, now: number): Promise<void> {
    const policy = await lockOpenPolicy(q, shipId);
    if (policy) await closePolicy(q, policy.id, policy.expires_at <= now ? 'expired' : 'transfer', now);
  }

  /** 专属舰收回时按未使用期限退费，按游戏币向下取整，单独写一笔 F06。 */
  async refundRecall(q: Queryable, ship: Pick<ShipRow, 'id' | 'owner_character_id'>, now: number): Promise<InsuranceSettlement | null> {
    const policy = await lockOpenPolicy(q, ship.id);
    if (!policy) return null;
    const expired = policy.expires_at <= now;
    const matches = policy.character_id === ship.owner_character_id;
    await closePolicy(q, policy.id, expired ? 'expired' : matches ? 'recall' : 'transfer', now);
    if (expired || !matches) return null;
    const remaining = policy.expires_at - Math.max(now, policy.starts_at);
    const amount = Math.floor(policy.premium * (remaining / (policy.expires_at - policy.starts_at)));
    if (amount === 0) return null;
    await addBalance(q, 'character', policy.character_id, amount, 'F06', { type: 'insuranceRecall', id: policy.id }, now);
    return { policyId: policy.id, characterId: policy.character_id, amount };
  }
}
