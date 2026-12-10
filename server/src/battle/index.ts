import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer } from '../game';
import { militaryOf, reply } from '../military/index';
import { strategicOf } from '../strategic/index';
import { fleetsByIds } from '../military/fleetRepo';
import { pruneReports } from './battleRepo';
import { BattleService } from './battleService';
import { Handoff } from './handoff';

export { BattleService, SYSTEM_SITE, sidePower, type BattleHooks, type LiveBattle } from './battleService';
export { Handoff, NO_PLAYER_MS } from './handoff';

/** 战斗推进的扫描间隔（数值结算本身每 10 s 一轮）。 */
export const BATTLE_SCAN_MS = 2_000;
/** 战报保存 30 天（M3 工程决定 6）。 */
export const REPORT_KEEP_MS = 30 * 86_400_000;

const mods = new WeakMap<GameServer, { battles: BattleService; handoff: Handoff }>();

/** 取战斗服务（预案模块和测试用）。 */
export function battlesOf(game: GameServer): BattleService {
  const m = mods.get(game);
  if (!m) throw new Error('战斗模块还没有登记');
  return m.battles;
}

/** 取交接服务（测试用）。 */
export function handoffOf(game: GameServer): Handoff {
  const m = mods.get(game);
  if (!m) throw new Error('战斗模块还没有登记');
  return m.handoff;
}

/**
 * 战斗模块（M3 任务 6、7）：
 * - encounter → 开战或加入进行中的战斗；每 2 s 推进（数值结算每 10 s 一轮，有玩家在场时切到实时）；
 * - 消息 BattleReportList 380、BattleReportGet 381；开服恢复未结束的战斗；每日维护时删掉 30 天前的战报。
 */
export function register(game: GameServer): void {
  const strategic = strategicOf(game);
  const svc = new BattleService(game, militaryOf(game).commanders, strategic);
  const handoff = new Handoff(game, svc);
  handoff.install();
  mods.set(game, { battles: svc, handoff });
  strategic.hooks.battles = () => svc.list();
  // 防御预案（任务 8）：死守的驻军不撤退；开战或有舰队加入时按增援规则调兵
  const defense = militaryOf(game).defense;
  svc.hooks.retreatOverride = (q, f) => defense.retreatOverride(q, f);
  // M6 任务 8：补给与士气修正（数值结算、实时落地共用）；战斗结束时判定指挥官命运
  const mil = militaryOf(game);
  svc.hooks.supplyMods = (f) => mil.supply.modsOfRow(f);
  svc.hooks.onFinish = (q, b) => mil.fate.onBattleFinish(q, b);
  game.events.on('battleStarted', async (e) => {
    await defense.onBattle(e.battleId, e.systemId, e.fleetIds);
  });
  game.events.on('battleEnded', (e) => defense.forgetBattle(e.battleId));

  game.events.on('encounter', async (e) => {
    await svc.onEncounter(e);
  });
  // 舰队到达有战斗的星系：所有者在战斗里就加入那一方（例如防御预案调来的增援）
  game.events.on('fleetArrived', async (e) => {
    if (e.battleHandled) return;
    const b = svc.battleIn(e.systemId);
    if (!b) return;
    const [f] = await fleetsByIds(game.db, [e.fleetId]);
    if (f && f.system_id === e.systemId && f.status !== 'marching' && f.status !== 'combat') await svc.join(b, [f]);
  });
  game.registerHandler(MsgType.BattleReportList, async (s) => reply({ reports: await svc.reportList(s.characterId) }), { readOnly: true });
  game.registerHandler(
    MsgType.BattleReportGet,
    async (s, p) => {
      const r = await svc.report(s.characterId, p.reportId as number);
      return r ? { err: null, payload: r } : { err: { code: 'INVALID_INPUT', params: { field: 'reportId' } } };
    },
    { readOnly: true },
  );
  game.scheduler.every('battleTick', BATTLE_SCAN_MS, () => svc.tick());
  game.onBoot('battleResume', () => svc.boot());
  game.events.on('daily', () => pruneReports(game.db, game.now() - REPORT_KEEP_MS));
}
