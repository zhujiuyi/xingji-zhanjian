import type {
  CommanderAssignPayload,
  CommanderHirePayload,
  FleetDismissPayload,
  FleetOrganizePayload,
  FleetRecruitPayload,
  FleetTacticsPayload,
  FleetTemplateApplyPayload,
  FleetTemplateSavePayload,
} from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer, Reply } from '../game';
import { CommanderService } from './commanderService';
import { FleetService } from './fleetService';

export { CommanderService, statsOf } from './commanderService';
export { DAY_MS, FleetService, poolOf, RENT_CODE } from './fleetService';

/** 收租和自动补员的扫描间隔。 */
export const RENT_SCAN_MS = 60_000;

export interface MilitaryModule {
  fleets: FleetService;
  commanders: CommanderService;
}

const mods = new WeakMap<GameServer, MilitaryModule>();

/** 取军队模块（其他 M3 模块、测试、GM 命令用）。 */
export function militaryOf(game: GameServer): MilitaryModule {
  const m = mods.get(game);
  if (!m) throw new Error('军队模块还没有登记');
  return m;
}

export const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && !Array.isArray(r) ? { err: r as Fail } : { err: null, payload: r ?? {} };

/**
 * 军队模块（M3 任务 3、4、8）：
 * - 消息 MilitaryQuery 360 ～ HireOffersQuery 369：雇佣、解雇、编制、模板、战术风格；
 * - 指挥官：招募池（MilitaryQuery 带回停靠站的招募池）、雇佣、派遣、解雇、日薪；
 * - 每 60 s 收一次到期的日租和日薪（S10，钱不够整支解雇 / 指挥官离开）并给停在船坞的舰队自动补员。
 */
export function register(game: GameServer): void {
  const fleets = new FleetService(game);
  const commanders = new CommanderService(game, fleets);
  mods.set(game, { fleets, commanders });

  game.registerHandler(
    MsgType.MilitaryQuery,
    async (s) => reply({ ...(await fleets.overview(s.characterId)), pool: await commanders.poolFor(s.characterId) }),
    { readOnly: true },
  );
  game.registerHandler(MsgType.HireOffersQuery, async () => reply({ offers: fleets.hireOffers() }), { readOnly: true });
  game.registerHandler(MsgType.FleetRecruit, async (s, p) => reply(await fleets.recruit(s.characterId, p as unknown as FleetRecruitPayload)));
  game.registerHandler(MsgType.FleetDismiss, async (s, p) => reply(await fleets.dismiss(s.characterId, p as unknown as FleetDismissPayload)));
  game.registerHandler(MsgType.FleetOrganize, async (s, p) => reply(await fleets.organize(s.characterId, p as unknown as FleetOrganizePayload)));
  game.registerHandler(MsgType.FleetTemplateSave, async (s, p) => reply(await fleets.saveTemplate(s.characterId, p as unknown as FleetTemplateSavePayload)));
  game.registerHandler(MsgType.FleetTemplateApply, async (s, p) => reply(await fleets.applyTemplate(s.characterId, p as unknown as FleetTemplateApplyPayload)));
  game.registerHandler(MsgType.FleetTactics, async (s, p) => reply(await fleets.setTactics(s.characterId, p as unknown as FleetTacticsPayload)));
  game.registerHandler(MsgType.CommanderHire, async (s, p) => reply(await commanders.hire(s.characterId, (p as unknown as CommanderHirePayload).commanderId)));
  game.registerHandler(MsgType.CommanderAssign, async (s, p) => reply(await commanders.assign(s.characterId, p as unknown as CommanderAssignPayload)));

  game.scheduler.every('fleetRent', RENT_SCAN_MS, async () => {
    await fleets.collectRent();
    await commanders.collectWages();
    await fleets.autoReplenish();
  });
}
