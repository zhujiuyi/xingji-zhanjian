import type { ColonyEditRequest, ColonyQueryRequest, ColonyScanRequest, ColonyTransferRequest, OrbitalMoveRequest, OrbitalQueryRequest } from '@xj/shared/colony/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer, Reply } from '../game';
import { territoryOf } from '../territory/index';
import { ColonyService } from './colonyService';

export { ColonyService, STATION_PROCESS_MAX_RUNS, type ColonyHooks, type PlanetLord } from './colonyService';

/** 产出每小时结算一次（工程决定 11）；转运到达、NPC 空间站行星加工交付每 10 秒扫一次到期索引 */
export const COLONY_SETTLE_MS = 3_600_000;
export const COLONY_DUE_SCAN_MS = 10_000;

const mods = new WeakMap<GameServer, ColonyService>();

/**
 * 取殖民地服务（测试、GM、其他模块用）。
 * 给其他任务的挂接点：`colonyOf(game).hooks.planetLord`（任务 5：星球直接持有者、出口税率、准入）、
 * `colonyOf(game).hooks.industryBonus`（任务 10 / 12：本星球产业加成，拍板 5）可整体替换；
 * `colonyOf(game).settleAll(t)`、`completeDue(t)` 给 GM 和压测。
 */
export function colonyOf(game: GameServer): ColonyService {
  const m = mods.get(game);
  if (!m) throw new Error('殖民地模块还没有登记');
  return m;
}

const isId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const bad = (field: string): Reply => ({ err: { code: 'INVALID_INPUT', params: { field } } });
const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string' ? { err: r as Fail } : { err: null, payload: r ?? {} };

/**
 * 殖民地模块（M5 任务 7）：建立与放弃（上限 1 + 行星开发）、指挥中心升级与设施（S12）、浓度图与行星扫描、开采程序与产量
 * （300 × 浓度 × 程序系数 × (1 + 产业加成)）、按格枯竭与恢复、加工链、仓储上限、发射台与轨道货站转运和出口税（S13 / T）、
 * 准入、每小时结算与惰性补算、NPC 空间站行星加工（S03）。
 * - ColonyQuery 482（只读）→ ColonyListView；ColonyEdit 483 → ColonyEditResult；ColonyScan 484 → ColonyScanView；
 *   ColonyTransfer 485 → ColonyTransferResult；OrbitalQuery 486（只读）→ OrbitalView；OrbitalMove 487 → OrbitalView。
 * - 推送 ColonyUpdate 242：定时结算后的最新视图、转运到达。
 * - 定时：colonySettle 每小时结算全部有殖民地或浓度在恢复的星球；colonyDue 每 10 秒；每日维护后再结算一次；开服先补算。
 */
export function register(game: GameServer): void {
  const s = new ColonyService(game);
  mods.set(game, s);
  // 任务 10：本星球产业加成改用领地模块的正式查询（拍板 5；领地模块先登记，缺维持物资时为 0）
  const dev = territoryOf(game).planetDev;
  if (dev) s.hooks.industryBonus = (q, planetId) => dev.colonyIndustryBonus(q, planetId);

  game.registerHandler(
    MsgType.ColonyQuery,
    async (ss, p) => {
      const q = p as unknown as ColonyQueryRequest;
      if (q?.colonyId != null && !isId(q.colonyId)) return bad('colonyId');
      return reply(await s.list(ss.characterId, q?.colonyId ?? undefined));
    },
    { readOnly: true },
  );
  game.registerHandler(MsgType.ColonyEdit, async (ss, p) => reply(await s.edit(ss.characterId, p as unknown as ColonyEditRequest)));
  game.registerHandler(
    MsgType.ColonyScan,
    async (ss, p) => {
      const q = p as unknown as ColonyScanRequest;
      return isId(q?.planetId) ? reply(await s.scan(ss.characterId, q.planetId)) : bad('planetId');
    },
    { readOnly: true },
  );
  game.registerHandler(MsgType.ColonyTransfer, async (ss, p) => reply(await s.transfer(ss.characterId, p as unknown as ColonyTransferRequest)));
  game.registerHandler(
    MsgType.OrbitalQuery,
    async (ss, p) => {
      const q = p as unknown as OrbitalQueryRequest;
      return isId(q?.planetId) ? reply(await s.orbital(ss.characterId, q.planetId)) : bad('planetId');
    },
    { readOnly: true },
  );
  game.registerHandler(MsgType.OrbitalMove, async (ss, p) => reply(await s.orbitalMove(ss.characterId, p as unknown as OrbitalMoveRequest)));

  game.scheduler.every('colonySettle', COLONY_SETTLE_MS, async (at) => {
    await s.settleAll(Math.max(at, game.now()));
  });
  game.scheduler.every('colonyDue', COLONY_DUE_SCAN_MS, async (at) => {
    await s.completeDue(Math.max(at, game.now()));
  });
  game.events.on('daily', async () => {
    await s.settleAll(game.now());
  });
  game.onBoot('colonyCatchUp', async (info) => {
    await s.completeDue(info.now);
    await s.settleAll(info.now);
  });
}
