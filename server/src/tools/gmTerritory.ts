import type { FactionKey } from '@xj/shared/config/types';
import { FACTIONS } from '@xj/shared/config/types';
import { rankNameOf, WEEK_MS, weekStartOf } from '@xj/shared/formulas/faction';
import { devCapsOf } from '@xj/shared/formulas/territory';
import type { DevDirection } from '@xj/shared/territory/types';
import { runDailyMaintenance, type AuditResult } from '../audit/index';
import { lastDailyDay } from '../audit/auditRepo';
import { corpById, memberOf, type CorpRow } from '../corp/corpRepo';
import type { Db, Queryable } from '../db/db';
import { addContribution, factionOf } from '../faction/index';
import { ensureRankRecord, rankRecord, updateRankRecord } from '../faction/factionRepo';
import type { GameServer } from '../game';
import { structuresOf } from '../structure/index';
import { territoryOf } from '../territory/index';
import { latestBillWeek } from '../territory/tributeRepo';
import { DAY_MS } from '../util/scheduler';

/**
 * M5 任务 14：领地相关 GM 命令的服务层（gm.ts 的 rank-set、pool-add、auction-finish、week-roll、planet-dev、structure-finish
 * 调这里；测试直接调这些函数）。都不能在事务里调用（各自开事务）。
 */

// ———————————————— 参数解析 ————————————————

/** 爵位写级数 0～7，或当前效忠势力（缺省玄穹）的爵位叫法（男爵、曜士、根领……；也认其他势力的叫法） */
export function parseRank(game: GameServer, s: string | undefined, faction: FactionKey | null): number {
  if (s == null || s === '') throw new Error('缺少爵位');
  const max = game.pack.faction.rankThresholds.length - 1;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (n > max) throw new Error(`爵位级要在 0～${max} 之间`);
    return n;
  }
  const names = game.pack.faction.rankNames;
  const order = [faction ?? 'xuanqiong', ...FACTIONS.filter((f) => f !== faction)] as FactionKey[];
  for (const f of order) {
    const i = (names[f] ?? []).indexOf(s);
    if (i >= 0) return i;
  }
  throw new Error(`未知爵位 ${s}；写 0～${max} 或爵位叫法（${(names[faction ?? 'xuanqiong'] ?? []).join('、')}）`);
}

const DIR_ALIAS: Record<string, DevDirection> = { pop: 'pop', ind: 'ind', res: 'res', def: 'def', 人口: 'pop', 产业: 'ind', 工业: 'ind', 科研: 'res', 防御: 'def' };

/** 开发方向写 pop / ind / res / def 或 人口 / 产业 / 科研 / 防御 */
export function parseDir(s: string | undefined): DevDirection {
  const d = s ? DIR_ALIAS[s] : undefined;
  if (!d) throw new Error(`未知开发方向 ${s ?? ''}；写 pop|ind|res|def 或 人口|产业|科研|防御`);
  return d;
}

/** 正整数参数 */
export function parsePositiveInt(s: string | undefined, what: string): number {
  const n = Number(s);
  if (!s || !Number.isSafeInteger(n) || n <= 0) throw new Error(`${what}必须是正整数`);
  return n;
}

/** 星球写编号或名字 */
export function parsePlanet(game: GameServer, s: string | undefined): number {
  if (!s) throw new Error('缺少星球编号');
  if (/^\d+$/.test(s) && game.map.planets[Number(s)]) return Number(s);
  const hit = Object.values(game.map.planets).filter((p) => p.name === s);
  if (hit.length === 1) return hit[0].id;
  throw new Error(`没有星球 ${s}`);
}

/**
 * 军团写编号、名称、简称，或写成员角色名（取其所在军团）。
 */
export async function resolveCorp(q: Queryable, ref: string | undefined): Promise<CorpRow> {
  if (!ref) throw new Error('缺少军团或角色');
  if (/^#?\d+$/.test(ref)) {
    const c = await corpById(q, Number(ref.replace('#', '')));
    if (c) return c;
  }
  const [byName] = await q.query<{ id: number }>(
    `select id from corp where disbanded_at is null and (name = $1 or upper(ticker) = upper($1)) order by id limit 1`,
    [ref],
  );
  if (byName) return (await corpById(q, Number(byName.id)))!;
  const [ch] = await q.query<{ id: number }>(`select id from character where name = $1`, [ref]);
  if (ch) {
    const m = await memberOf(q, Number(ch.id));
    if (!m) throw new Error(`角色 ${ref} 不在军团里`);
    const c = await corpById(q, Number(m.corp_id));
    if (c) return c;
  }
  throw new Error(`没有军团或角色 ${ref}`);
}

// ———————————————— rank-set ————————————————

export interface RankSetResult {
  faction: FactionKey;
  from: number;
  to: number;
  cumulative: number;
}

/**
 * 把角色在当前效忠势力的爵位设为 rank：累计贡献调到该级门槛（不足补到门槛，超过下一级门槛则降到本级门槛；流水来源 gm，审计对得上），
 * 爵位记录同步写成 rank。升级走正常晋升结算（通知、专属蓝图）；降级只改记录，已发的蓝图不收回。自由人报错。
 */
export async function gmRankSet(game: GameServer, charId: number, rank: number): Promise<RankSetResult> {
  const f = factionOf(game);
  const th = game.pack.faction.rankThresholds;
  if (!Number.isInteger(rank) || rank < 0 || rank >= th.length) throw new Error(`爵位级要在 0～${th.length - 1} 之间`);
  const from = await f.rankOf(charId);
  const before = await f.contributionOf(charId);
  if (!before.faction) throw new Error('自由人没有爵位：先效忠一个势力');
  const faction = before.faction;
  // 1) 累计不足：按正常获得补到门槛（晋升、通知、蓝图都走势力模块）
  if (before.cumulative < th[rank]) await f.service.gmGrant(charId, th[rank] - before.cumulative);
  // 2) 累计超过下一级门槛：降到本级门槛；爵位记录写成 rank
  await game.assets.queue.run(charId, () =>
    game.db.tx(async (q) => {
      const now = game.now();
      await f.service.ensureInit(q, charId, now);
      await ensureRankRecord(q, charId, faction, now);
      const cur = await f.contributionOf(charId, q);
      if (rank + 1 < th.length && cur.cumulative >= th[rank + 1]) {
        const r = await addContribution(q, {
          ownerType: 'character',
          ownerId: charId,
          faction,
          deltaCumulative: th[rank] - cur.cumulative,
          deltaAvailable: 0,
          source: 'gm',
          at: now,
        });
        if (!r) throw new Error('调整累计贡献失败');
      }
      const rr = await rankRecord(q, charId, faction, true);
      if (rr && rr.rank !== rank) await updateRankRecord(q, charId, faction, { rank, reached_at: now }, now);
    }),
  );
  await f.idle();
  const after = await f.contributionOf(charId);
  return { faction, from, to: await f.rankOf(charId), cumulative: after.cumulative };
}

export const rankLabel = (game: GameServer, faction: FactionKey, rank: number): string => rankNameOf(game.pack.faction, faction, rank);

// ———————————————— pool-add ————————————————

/** 军团贡献池加可用贡献（流水来源 gm，只加可用；不算“近 30 天转入”，不影响持有上限）。返回加后的可用余额。 */
export async function gmPoolAdd(game: GameServer, corpId: number, amount: number): Promise<{ corpId: number; faction: FactionKey; available: number }> {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('点数必须是正整数');
  return game.db.tx(async (q) => {
    const corp = await corpById(q, corpId, true);
    if (!corp) throw new Error(`没有军团 ${corpId}`);
    const r = await addContribution(q, {
      ownerType: 'corpPool',
      ownerId: corp.id,
      faction: corp.faction_key,
      deltaCumulative: 0,
      deltaAvailable: amount,
      source: 'gm',
      at: game.now(),
    });
    if (!r) throw new Error('贡献池入账失败');
    return { corpId: corp.id, faction: corp.faction_key as FactionKey, available: r.available };
  });
}

// ———————————————— auction-finish ————————————————

/** 立即结算拍品（不管截止时间）：给编号只结算这一件，不给则结算全部进行中的。返回每件的结果（已结束的为 null）。 */
export async function gmAuctionFinish(game: GameServer, lotId?: number): Promise<{ lotId: number; result: 'settled' | 'unsold' | null }[]> {
  const auction = territoryOf(game).auction!;
  await territoryOf(game).ensureInitialized();
  const ids =
    lotId != null ? [lotId] : (await game.db.query<{ id: number }>(`select id from fief_auction where status = 'open' order by id`)).map((r) => Number(r.id));
  const out: { lotId: number; result: 'settled' | 'unsold' | null }[] = [];
  for (const id of ids) out.push({ lotId: id, result: await auction.settle(id, true) });
  return out;
}

// ———————————————— week-roll ————————————————

/** GM 已推进到的周（server_state 键）：连续 week-roll 一次推进一周 */
export const WEEK_ROLL_KEY = 'gm_week_roll';

/**
 * 下一次 week-roll 要推进到的周一维护（UTC 05:00）：取“现在所在的周、上次 week-roll 到的周、已出账单的最新周”里最晚的，再往后一周。
 */
export async function nextRollWeek(db: Queryable, now: number): Promise<number> {
  const [r] = await db.query<{ value: number }>(`select value from server_state where key = $1`, [WEEK_ROLL_KEY]);
  const cursor = r ? Number(r.value) : null;
  const bills = await latestBillWeek(db);
  return Math.max(weekStartOf(now), cursor ?? -Infinity, bills ?? -Infinity) + WEEK_MS;
}

/**
 * 推进到周一维护之后：游戏时钟应已在 weekStart 之后（GM 命令用时钟偏移的离线 GameServer，测试用注入时钟）。
 * 跑一次那个周一的每日维护（daily 事件 → 审计 → weekly 事件：贡赋 settleWeek、竞拍 onWeekly，都按 weekStart 幂等），
 * 记下推进到的周；每日维护记录（last_daily_day）恢复成原值，免得真实时钟的每日维护停摆。
 */
export async function gmWeekRoll(game: GameServer, weekStart: number): Promise<{ weekStart: number; day: number; audit: AuditResult }> {
  if (game.now() < weekStart) throw new Error('游戏时钟还没到这个周一维护');
  const day = Math.floor(weekStart / DAY_MS);
  const prevDaily = await lastDailyDay(game.db);
  await territoryOf(game).ensureInitialized();
  const audit = await runDailyMaintenance(game, day, day - 1);
  if (prevDaily == null) await game.db.query(`delete from server_state where key = 'last_daily_day'`);
  else await game.db.query(`update server_state set value = $1 where key = 'last_daily_day'`, [prevDaily]);
  await game.db.query(
    `insert into server_state (key, value) values ($1, $2) on conflict (key) do update set value = greatest(server_state.value, excluded.value)`,
    [WEEK_ROLL_KEY, weekStart],
  );
  return { weekStart, day, audit };
}

// ———————————————— planet-dev ————————————————

/** 直接设星球某方向的开发等级（0～上限），提交后推送。返回上限。 */
export async function gmPlanetDev(game: GameServer, planetId: number, dir: DevDirection, level: number): Promise<{ cap: number }> {
  const t = territoryOf(game);
  await t.ensureInitialized();
  const p = game.map.planets[planetId];
  if (!p) throw new Error(`没有星球 ${planetId}`);
  const cap = devCapsOf(p.potentials, game.pack.planetDev)[dir];
  if (!Number.isSafeInteger(level) || level < 0 || level > cap) throw new Error(`等级要在 0～${cap} 之间（该星球 ${dir} 方向上限 ${cap}）`);
  const ch = await game.db.tx((q) => t.planetDev!.setLevel(q, planetId, dir, level));
  t.planetDev!.publish([ch]);
  return { cap };
}

// ———————————————— structure-finish ————————————————

/** 让建筑的部署 / 拆除读条现在结束并结算。返回结算结果和结算后的状态（被拆除为 null）。 */
export async function gmStructureFinish(game: GameServer, structureId: number): Promise<{ kind: string; state: string | null }> {
  const [row] = await game.db.query<{ id: number }>(`select id from structure where id = $1`, [structureId]);
  if (!row) throw new Error(`没有建筑 ${structureId}`);
  const r = await structuresOf(game).finishTimers(structureId);
  const [after] = await game.db.query<{ state: string }>(`select state from structure where id = $1`, [structureId]);
  return { kind: r.kind, state: after?.state ?? null };
}

// ———————————————— 命令行 ————————————————

export const TERRITORY_GM_COMMANDS = ['rank-set', 'pool-add', 'auction-finish', 'week-roll', 'planet-dev', 'structure-finish'] as const;

export const TERRITORY_GM_USAGE = [
  '  rank-set <角色名> <爵位>        设爵位（0～7 或爵位叫法，如 男爵）：累计贡献调到该级门槛（流水来源 gm），爵位记录同步',
  '  pool-add <军团或角色> <点数>    军团贡献池加可用贡献（流水来源 gm；军团写编号、名称、简称或成员角色名）',
  '  auction-finish [拍品编号]       立即结算拍品；不带编号结算全部进行中的',
  '  week-roll                     推进到下一个周一维护之后：跑那天的每日维护并发 weekly（贡赋出账、竞拍开新批）；连续执行一次推进一周',
  '  planet-dev <星球> <方向> <等级>  直接设星球开发等级（方向 pop|ind|res|def 或 人口|产业|科研|防御）',
  '  structure-finish <建筑编号>     让建筑的部署 / 拆除读条现在结束',
];

export interface TerritoryGmCtx {
  db: Db;
  /** 建一个不开网络的 GameServer；now 给了就用它当游戏时钟 */
  makeGame: (now?: () => number) => GameServer;
  /** 角色名 → 角色编号 */
  charIdOf: (name: string | undefined) => Promise<number>;
  out: (line: string) => void;
  /** 真实时间（缺省 Date.now） */
  now?: () => number;
}

/** 执行一条领地 GM 命令；不是本组命令返回 false。用完的 GameServer 在这里停掉（等后台任务做完）。 */
export async function runTerritoryGm(cmd: string | undefined, args: string[], ctx: TerritoryGmCtx): Promise<boolean> {
  if (!cmd || !(TERRITORY_GM_COMMANDS as readonly string[]).includes(cmd)) return false;
  const realNow = ctx.now ?? Date.now;
  let game: GameServer | null = null;
  const g = (now?: () => number) => (game ??= ctx.makeGame(now));
  const out = ctx.out;
  try {
    switch (cmd) {
      case 'rank-set': {
        const charId = await ctx.charIdOf(args[0]);
        const loyalty = await factionOf(g()).loyaltyOf(charId);
        const rank = parseRank(g(), args[1], loyalty);
        const r = await gmRankSet(g(), charId, rank);
        out(`${args[0]}：${rankLabel(g(), r.faction, r.from)} → ${rankLabel(g(), r.faction, r.to)}（爵位级 ${r.to}），累计贡献 ${r.cumulative}`);
        break;
      }
      case 'pool-add': {
        const corp = await resolveCorp(ctx.db, args[0]);
        const amount = parsePositiveInt(args[1], '点数');
        const r = await gmPoolAdd(g(), corp.id, amount);
        out(`军团 #${corp.id}「${corp.name}」[${corp.ticker}] 贡献池 +${amount}，可用 ${r.available}`);
        break;
      }
      case 'auction-finish': {
        const lotId = args[0] == null ? undefined : parsePositiveInt(args[0], '拍品编号');
        const rs = await gmAuctionFinish(g(), lotId);
        if (!rs.length) out('没有进行中的拍品');
        const label = { settled: '成交', unsold: '流拍', none: '已结束或不存在（未改动）' } as const;
        for (const r of rs) out(`拍品 #${r.lotId}：${label[r.result ?? 'none']}`);
        const n = rs.filter((r) => r.result === 'settled').length;
        if (rs.length > 1) out(`共 ${rs.length} 件：成交 ${n}，流拍 ${rs.filter((r) => r.result === 'unsold').length}`);
        break;
      }
      case 'week-roll': {
        const weekStart = await nextRollWeek(ctx.db, realNow());
        const at = weekStart + 60_000;
        const r = await gmWeekRoll(g(() => Math.max(at, realNow())), weekStart);
        const [bills] = await ctx.db.query<{ n: number }>(`select count(*)::int as n from tribute_bill where week = $1`, [weekStart]);
        const [lots] = await ctx.db.query<{ n: number }>(`select count(*)::int as n from fief_auction where status = 'open'`);
        out(
          `已推进到 ${new Date(weekStart).toISOString().slice(0, 16).replace('T', ' ')} UTC 周一维护之后（日序号 ${r.day}）：` +
            `审计${r.audit.ok ? '通过' : `发现 ${r.audit.alerts.length} 项异常`}；本周贡赋账单 ${Number(bills?.n ?? 0)} 张；进行中拍品 ${Number(lots?.n ?? 0)} 件`,
        );
        out('注意：本次维护按推进后的时钟执行，新开拍品的截止时间在那一周的周四；真实时钟的每日维护记录已恢复');
        break;
      }
      case 'planet-dev': {
        const planetId = parsePlanet(g(), args[0]);
        const dir = parseDir(args[1]);
        const level = Number(args[2]);
        if (args[2] == null || !Number.isSafeInteger(level)) throw new Error('等级必须是整数');
        const r = await gmPlanetDev(g(), planetId, dir, level);
        out(`星球 #${planetId}「${g().map.planets[planetId].name}」${dir} 方向等级设为 ${level}（上限 ${r.cap}）`);
        break;
      }
      case 'structure-finish': {
        const id = parsePositiveInt(args[0], '建筑编号');
        const r = await gmStructureFinish(g(), id);
        out(`建筑 #${id}：结算结果 ${r.kind}，现在状态 ${r.state ?? '已移除'}`);
        break;
      }
    }
  } finally {
    const done = game as GameServer | null;
    if (done) {
      await factionOf(done).idle();
      await done.shutdown();
    }
  }
  return true;
}
