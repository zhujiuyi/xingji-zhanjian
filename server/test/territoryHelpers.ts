import type { FactionKey } from '@xj/shared/config/types';
import type { MyCorpView } from '@xj/shared/corp/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { FiefKind } from '@xj/shared/territory/types';
import { corpOf } from '../src/corp/index';
import { addBalance } from '../src/db/repos/walletRepo';
import type { GameServer } from '../src/game';
import { territoryOf, type FiefRow } from '../src/territory/index';
import { lotById, type LotRow } from '../src/territory/auctionRepo';
import { gmAuctionFinish, gmPoolAdd, gmRankSet } from '../src/tools/gmTerritory';
import { makePlayer } from './gameHelpers';

/**
 * M5 测试辅助（任务 14）：一键建“男爵军团 + 贡献池 + 领地仓库”、快速拿一块封地、开拍并推进到截止。
 * 都不能在事务里调用。时钟由测试注入（GameServer 的 now 选项），推进时钟的回调由调用方给。
 */

const okOf = <R>(r: R | Fail): R => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(JSON.stringify(r));
  return r as R;
};

export interface BaronCorp {
  leader: number;
  username: string;
  password: string;
  corpId: number;
  faction: FactionKey;
  /** 领地仓库所在空间站（军团长克隆基地，建军团时开了办公室） */
  station: number;
  /** 领地仓库的机库分部编号（物品 location_type = 'corpHangar'、location_id = hid） */
  hid: number;
}

let seq = 0;

/**
 * 男爵军团：新角色升到 rank（缺省 3 男爵，累计贡献补到门槛、流水来源 gm）、给 50,000,000 币，建军团（在克隆基地开办公室），
 * 贡献池加 pool 点可用贡献（来源 gm，不计“近 30 天转入”，持有上限保持男爵基础值），领地仓库设在该空间站分区 division。
 */
export async function baronCorp(
  game: GameServer,
  o: { name?: string; faction?: FactionKey; rank?: number; pool?: number; division?: number; isk?: number } = {},
): Promise<BaronCorp> {
  const n = ++seq;
  const faction = o.faction ?? 'xuanqiong';
  const p = await makePlayer(game, o.name ?? `领主${n}`, faction);
  await gmRankSet(game, p.characterId, o.rank ?? 3);
  await game.db.tx((q) => addBalance(q, 'character', p.characterId, o.isk ?? 50_000_000, 'F10', undefined, game.now()));
  const v = okOf((await corpOf(game).create(p.characterId, { name: `领地团${n}`, ticker: `LD${n}` })) as MyCorpView | Fail);
  const corpId = v.corp!.id;
  if (o.pool) await gmPoolAdd(game, corpId, o.pool);
  const station = (await game.characterOf(p.characterId)).clone_base_station_id;
  const T = territoryOf(game).fiefs;
  okOf(await T.updateSettings(p.characterId, { warehouse: { stationId: station, division: o.division ?? 1 } }));
  const wh = await T.warehouseOf(game.db, corpId);
  if (!wh) throw new Error('领地仓库没有设好');
  return { leader: p.characterId, username: p.username, password: p.password, corpId, faction, station, hid: wh.hangarDivisionId };
}

/**
 * 给军团一块封地（GM 方式：assignFief(..., 'gm') + publish）：在 faction（缺省军团所属势力）当前可开拍的封地里，
 * 按离首都由近到远取第一块符合 kind（缺省星球）和 filter 的。返回封地行（取得前的）。
 */
export async function grantFief(
  game: GameServer,
  corpId: number,
  o: { kind?: FiefKind; faction?: FactionKey; filter?: (f: FiefRow) => boolean; fiefId?: number } = {},
): Promise<FiefRow> {
  const T = territoryOf(game).fiefs;
  await territoryOf(game).ensureInitialized();
  const faction = o.faction ?? ((await game.db.query<{ faction_key: FactionKey }>(`select faction_key from corp where id = $1`, [corpId]))[0]?.faction_key as FactionKey);
  let fief: FiefRow | undefined;
  if (o.fiefId != null) fief = (await T.fiefById(game.db, o.fiefId)) ?? undefined;
  else {
    const kind = o.kind ?? 'planet';
    const ok = (f: FiefRow) => f.kind === kind && (!o.filter || o.filter(f));
    fief = (await T.auctionableFiefs(game.db, faction)).map((c) => c.fief).find(ok);
    if (!fief) {
      // 可开拍的都在拍卖里（开服第一批）：取一件还没人出价的拍品的封地，先按流拍结束
      const idx = await T.indexOfFaction(game.db, faction);
      const cands = idx.rows.filter((r) => r.holder_type == null && !idx.coveredBy(r.kind, r.target_id) && ok(r));
      const open = await game.db.query<{ id: number; fief_id: number }>(
        `select id, fief_id from fief_auction where status = 'open' and top_bid is null and fief_id = any($1::bigint[]) order by id`,
        [cands.map((r) => r.id)],
      );
      if (open.length) {
        fief = cands.find((r) => r.id === Number(open[0].fief_id));
        await gmAuctionFinish(game, Number(open[0].id));
      }
    }
  }
  if (!fief) throw new Error('没有符合条件的封地');
  const target = fief;
  const ch = await game.db.tx((q) => T.assignFief(q, target.id, { type: 'corp', id: corpId }, 'gm'));
  T.publish([ch]);
  return fief;
}

/**
 * 进行中的拍品（先 tick 一次：开服第一批在第一次 tick 开拍）。可按势力、封地种类、有没有贵族参与筛选；按编号排序。
 */
export async function openLots(
  game: GameServer,
  o: { faction?: FactionKey; kind?: FiefKind; nobles?: 'none' | 'some' } = {},
): Promise<LotRow[]> {
  await territoryOf(game).auction!.tick();
  const rows = await game.db.query<{ id: number; kind: FiefKind }>(
    `select a.id, f.kind from fief_auction a join fief f on f.id = a.fief_id where a.status = 'open' and a.faction_key = $1 order by a.id`,
    [o.faction ?? 'xuanqiong'],
  );
  const out: LotRow[] = [];
  for (const r of rows) {
    if (o.kind && r.kind !== o.kind) continue;
    const lot = (await lotById(game.db, Number(r.id)))!;
    if (o.nobles === 'none' && lot.nobles.length) continue;
    if (o.nobles === 'some' && !lot.nobles.length) continue;
    out.push(lot);
  }
  return out;
}

/**
 * 把时钟推进到拍品截止之后（advance(t) 由测试把注入时钟设为 t），跑贵族跟价和截止结算。返回结算后的拍品行。
 */
export async function closeLot(game: GameServer, lotId: number, advance: (t: number) => void): Promise<LotRow> {
  const lot = await lotById(game.db, lotId);
  if (!lot) throw new Error(`没有拍品 ${lotId}`);
  advance(Math.max(game.now(), lot.ends_at + 1));
  await territoryOf(game).auction!.tick();
  // 截止前最后时刻的出价会把截止往后推：推到不再延长为止
  for (let i = 0; i < 20; i++) {
    const r = (await lotById(game.db, lotId))!;
    if (r.status !== 'open') return r;
    advance(Math.max(game.now(), r.ends_at + 1));
    await territoryOf(game).auction!.tick();
  }
  throw new Error(`拍品 ${lotId} 推进后仍未结算`);
}

/** 军团长出价 amount 后推进到截止并结算（没有对手时直接成交）。返回结算后的拍品行。 */
export async function bidAndClose(game: GameServer, charId: number, lotId: number, amount: number, advance: (t: number) => void): Promise<LotRow> {
  okOf(await territoryOf(game).auction!.bid(charId, { lotId, amount }));
  return closeLot(game, lotId, advance);
}
