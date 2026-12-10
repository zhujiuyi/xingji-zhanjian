import { registerFleetGroups } from './fleetGroups';
import type {
  DefensePlanDeletePayload,
  DefensePlanSavePayload,
  DelegationGrantPayload,
  DelegationRevokePayload,
  DelegationStructureRulesPayload,
  PlanetShieldTogglePayload,
  CommanderAssignPayload,
  CommanderHirePayload,
  FleetDismissPayload,
  FleetOrganizePayload,
  FleetRecruitPayload,
  FleetTacticsPayload,
  FleetTemplateApplyPayload,
  FleetTemplateSavePayload,
  CaptiveActionRequest,
  ShipyardRecruitRequest,
  SupplySettingsRequest,
} from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer, Reply } from '../game';
import { NpcAi } from '../ai/npcAi';
import type { StrategicService } from '../strategic/strategicService';
import { CommanderFateService } from './commanderFateService';
import { CommanderService } from './commanderService';
import { DefenseService } from './defenseService';
import { DelegationService } from './delegationService';
import { fleetById, templatesOf } from './fleetRepo';
import { FleetService } from './fleetService';
import { ShipyardService } from './shipyardService';
import { RealtimeCommand } from './realtimeCommand';
import { SupplyService } from './supplyService';
import { activeStationCommand, toggleStationCommand } from './stationCommand';

export { CommanderService, statsOf } from './commanderService';
export { DefenseService } from './defenseService';
export { DelegationService } from './delegationService';
export { DAY_MS, FleetService, poolOf, RENT_CODE } from './fleetService';
export { applySupplyToShip, canManageFleets, factionRoleOf, SupplyService, type FactionRole } from './supplyService';
export { CommanderFateService, NEVER_DUE, type FateOutcome } from './commanderFateService';
export { canRecruit, ShipyardService } from './shipyardService';

/** 收租和自动补员的扫描间隔。 */
export const RENT_SCAN_MS = 60_000;

export interface MilitaryModule {
  fleets: FleetService;
  commanders: CommanderService;
  delegation: DelegationService;
  defense: DefenseService;
  /** M6 任务 8：补给、士气与军饷；指挥官命运与俘虏；船坞招募 */
  supply: SupplyService;
  fate: CommanderFateService;
  shipyard: ShipyardService;
  realtimeCommand: RealtimeCommand;
  /** 战略层服务（战略层模块登记时填入） */
  strategic?: StrategicService;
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
 * - 防御预案 DefensePlanSave / Delete / Query，授权 DelegationGrant / Revoke / Query（任务 8）；
 *   M5 任务 13：预案可挂本军团封地星球（驻守上限校验）、授权“建筑操作”DelegationStructureRules 396；
 * - 每 60 s 收一次到期的日租和日薪（S10，钱不够整支解雇 / 指挥官离开）并给停在船坞的舰队自动补员。
 */
export function register(game: GameServer): void {
  registerFleetGroups(game);
  const fleets = new FleetService(game);
  const commanders = new CommanderService(game, fleets);
  const delegation = new DelegationService(game);
  const defense = new DefenseService(game, delegation, () => {
    const s = mods.get(game)?.strategic;
    if (!s) throw new Error('战略层模块还没有登记');
    return s;
  });
  const supply = new SupplyService(game);
  const fate = new CommanderFateService(game, supply);
  const shipyard = new ShipyardService(game, supply, delegation);
  const realtimeCommand = new RealtimeCommand(game, commanders);
  mods.set(game, { fleets, commanders, delegation, defense, supply, fate, shipyard, realtimeCommand });
  // 实时指挥：所有者，或持有“实时指挥”授权的人（仍需身在该星系，由实时指令本身保证）
  NpcAi.canCommand = (by, owner, fleet) => owner != null && (by === owner || (fleet ? !!delegation.fleetGrant(by, fleet, 'realtime') : delegation.allowed(by, owner, 'realtime')));
  NpcAi.onCommand = (by, squadron, action) => {
    realtimeCommand.commanded(by, squadron);
    if (squadron.owner == null || squadron.owner === by) return;
    const grantor = squadron.fleet ? delegation.fleetGrant(by, squadron.fleet, 'realtime')?.grantor_id : squadron.owner;
    const session = game.sessions.get(by);
    const station = session && activeStationCommand(game, session);
    const detail = station ? { stationId: station.stationId, systemId: session.systemId } : undefined;
    if (grantor != null) void delegation.record(by, grantor, squadron.fleet?.id ?? null, station ? `驻站 · ${action}` : action, detail).catch((error) => game.log(String(error)));
  };
  game.registerHandler(MsgType.StationCommand, async (s, p) => reply(await toggleStationCommand(game, s, p.active)));
  game.events.on('fleetChanged', async ({ fleetId }) => {
    const affected = [...game.universe.systems.values()].flatMap((sys) => [...sys.ai.squadrons.values()].filter((s) => s.fleet?.id === fleetId));
    if (!affected.length) return;
    const fleet = await fleetById(game.db, fleetId);
    for (const squadron of affected) if (squadron.fleet) squadron.fleet = fleet ?? { ...squadron.fleet, owner_only: true };
  });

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

  game.registerHandler(MsgType.DefensePlanSave, async (s, p) => reply(await defense.save(s.characterId, p as unknown as DefensePlanSavePayload)));
  game.registerHandler(MsgType.DefensePlanDelete, async (s, p) => reply(await defense.remove(s.characterId, (p as unknown as DefensePlanDeletePayload).planId)));
  game.registerHandler(MsgType.DefensePlanQuery, async (s) => reply({ plans: await defense.query(s.characterId) }), { readOnly: true });
  game.registerHandler(MsgType.DelegationGrant, async (s, p) => reply(await delegation.grant(s.characterId, p as unknown as DelegationGrantPayload)));
  game.registerHandler(MsgType.DelegationRevoke, async (s, p) => reply(await delegation.revoke(s.characterId, (p as unknown as DelegationRevokePayload).delegationId)));
  game.registerHandler(MsgType.DelegationQuery, async (s) => reply(await delegation.overview(s.characterId)), { readOnly: true });
  // 建筑操作授权（M5 任务 13）：被授权人设置炮台交战规则
  // 开关行星护盾（M6 任务 11）：本人或凭“建筑操作”授权
  game.registerHandler(MsgType.PlanetShieldToggle, async (s, p) => {
    const x = p as unknown as PlanetShieldTogglePayload;
    return reply(await delegation.setPlanetShield(s.characterId, Number(x?.planetId), x?.off));
  });
  game.registerHandler(MsgType.DelegationStructureRules, async (s, p) => {
    const x = p as unknown as DelegationStructureRulesPayload;
    return reply(await delegation.setStructureRules(s.characterId, Number(x?.structureId), x?.turretRules));
  });
  game.onBoot('delegationLoad', () => delegation.load());
  game.events.on('daily', () => delegation.load());

  // —— M6 任务 8：补给与士气、军饷、指挥官命运与俘虏、船坞招募（消息 522～524）——
  // 不带 fleetId 的 SupplySettings、不带 commanderId 的 CaptiveAction、不带 typeKey 的 ShipyardRecruit 作查询用
  game.registerHandler(MsgType.SupplySettings, async (s, p) => {
    const x = p as unknown as Partial<SupplySettingsRequest>;
    if (x?.fleetId == null && p.coverage === true) return reply(await supply.coverage(s.characterId));
    if (x?.fleetId == null) return reply({ fleets: await supply.views(s.characterId) });
    return reply(await supply.setDepot(s.characterId, x as SupplySettingsRequest));
  });
  game.registerHandler(MsgType.CaptiveAction, async (s, p) => {
    const x = p as unknown as Partial<CaptiveActionRequest>;
    if (x?.commanderId == null) return reply({ captives: await fate.captives(s.characterId) });
    return reply(await fate.act(s.characterId, x as CaptiveActionRequest));
  });
  game.registerHandler(MsgType.ShipyardRecruit, async (s, p) => {
    const x = p as unknown as Partial<ShipyardRecruitRequest>;
    if (x?.typeKey == null) {
      if (typeof x?.delegationId === 'number') return reply({ jobs: [], fleets: await shipyard.delegatedFleetOptions(s.characterId, x.delegationId) });
      const [jobs, fleets, templates] = await Promise.all([shipyard.jobsOf(s.characterId), shipyard.fleetOptions(s.characterId), templatesOf(game.db, s.characterId)]);
      return reply({ jobs, fleets, templates: templates.map(({ id, name }) => ({ id, name })) });
    }
    return reply(await shipyard.recruit(s.characterId, x as ShipyardRecruitRequest));
  });
  game.registerHandler(MsgType.ShipyardAutoReplenish, async (s, p) => reply(await shipyard.configureAuto(s.characterId, p.fleetId as number, p.templateId as number | null, p.capture === true)));
  game.scheduler.every('fleetSupply', game.pack.supply.tickS * 1000, async (at) => {
    await supply.settle(Math.max(at, game.now()));
  });
  game.scheduler.every('commanderFate', RENT_SCAN_MS, async () => {
    await fate.settleDue();
  });
  game.scheduler.every('shipyardRecruit', 10_000, async () => {
    await shipyard.completeDue();
  });
  game.scheduler.every('shipyardAutoReplenish', RENT_SCAN_MS, async () => {
    await shipyard.autoReplenish();
  });
  game.events.on('daily', async (e) => {
    await supply.settleWages(e.day);
  });
  game.events.on('battleEnded', async (e) => {
    await fate.flushBattle(e.battleId, e.systemId);
  });
}
