import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import type { ChatMember } from '@xj/shared/social/chat';
import { decodeFleetOwner } from '@xj/shared/military/types';
import type { GameServer } from '../game';
import { fleetById } from '../military/fleetRepo';
import { agentsAt } from '../missions/repo';
import type { PlayerSession } from '../net/session';
import { nationOf } from '../nation/index';
import { controlOf } from '../territory/control';
import { punitiveWaves } from '../wreck/repo';
import type { ChatService } from './chat';

const officer = (faction: FactionKey): ChatMember => ({ charId: -(Object.keys(FACTION_NAME).indexOf(faction) + 1), name: `${FACTION_NAME[faction]}通讯官`, npc: true });

function lineFor(game: GameServer, event: string, faction: FactionKey, values: Record<string, string | number>, fallback = ''): string {
  const lines = game.pack.npcMessages?.find((entry) => entry.event === event)?.lines[faction] ?? [];
  const line = lines.length ? lines[Math.floor(Math.random() * lines.length)] : fallback;
  return line.replace(/\{([^}]+)\}/g, (name, key) => Object.hasOwn(values, key) ? String(values[key]) : name);
}

export async function presentNpc(game: GameServer, listener: PlayerSession): Promise<ChatMember[]> {
  if (game.universe.riftLayouts.has(listener.systemId)) return [];
  if (listener.dockedStationId != null && game.map.stations[listener.dockedStationId]) {
    const faction = controlOf(game).npcControllerOfSystem(listener.systemId);
    if (!faction) return [];
    const agents = (await agentsAt(game.db, listener.dockedStationId)).filter((agent) => agent.faction_key === faction);
    return [officer(faction), ...agents.map((agent): ChatMember => ({ charId: -10_000_000_000 - agent.id, name: agent.name, npc: true }))];
  }
  const system = game.universe.systems.get(listener.systemId);
  if (!system || !listener.known.size) return [];
  const visible = new Set([...system.ai.squadrons.values()].flatMap((s) =>
    s.fleet?.commander_id != null && s.shipIds.some((id) => listener.known.has(id)) ? [s.fleet.commander_id] : []));
  if (!visible.size) return [];
  const rows = await game.db.query<{ id: number; name: string }>('select id, name from npc_commander where id = any($1::bigint[]) order by id', [[...visible]]);
  return rows.map((row) => ({ charId: -20_000_000_000 - row.id, name: row.name, npc: true }));
}

const WAR: Record<FactionKey, string> = {
  xuanqiong: '帝国已向{target}宣战。各封臣整备舰队，等候军令。',
  yaoguang: '联邦议会已作出决议，正式与{target}进入战争状态。',
  nomos: '对象{target}威胁等级上调。舰队执行战时协议。',
  oseria: '群落已将{target}列为敌人。各巢调集守卫。',
};
const TRUCE: Record<FactionKey, string> = {
  xuanqiong: '与{target}的停战已经生效。此前下达的进攻军令一律撤回。',
  yaoguang: '联邦与{target}暂时停火。请在边境等待进一步通知。',
  nomos: '对象{target}停火协议生效。监控持续。',
  oseria: '与{target}的舰队暂且散去。群落将根扎得更深。',
};
const LOSS: Record<FactionKey, string> = {
  xuanqiong: '帝国已失去{target}。各舰听令，保持阵位。',
  yaoguang: '{target}的失守已经记录。请疏散附近的民用舰船。',
  nomos: '据点{target}丢失。收复优先级更新。',
  oseria: '{target}的根须断了。群落会记住这里。',
};

export function attachNpcVoices(game: GameServer, chat: ChatService): void {
  const factionOf = (value: string): FactionKey | null => Object.hasOwn(FACTION_NAME, value) ? value as FactionKey : null;
  game.events.on('diplomacyChanged', async ({ a, b, to }) => {
    if (to !== 'war' && to !== 'truce') return;
    const groups = [[a, b], [b, a]] as const;
    for (const [npc, rival] of groups) {
      const side = factionOf(npc);
      if (!side) continue;
      if (to === 'war' && !rival.startsWith('pf:')) continue;
      const rivalFaction = factionOf(rival);
      const target = rivalFaction ? FACTION_NAME[rivalFaction] : rival.startsWith('pf:') ? nationOf(game).service.byId(Number(rival.slice(3)))?.name ?? rival : rival;
      const text = lineFor(game, to === 'war' ? 'declareWar' : 'peaceSigned', side, { 势力名: target, target }, (to === 'war' ? WAR : TRUCE)[side]);
      await chat.publishNpc(officer(side), text, { faction: side });
      if (to === 'war') {
        const capital = Object.values(game.map.systems).find((sys) => sys.faction === side && sys.isCapital);
        if (capital) await chat.publishNpc(officer(side), text, { systemId: capital.id });
      }
    }
  });
  game.events.on('controlChanged', async ({ level, from, to, targetId }) => {
    if (level !== 'planet' || !from || !to?.startsWith('pf:')) return;
    const side = factionOf(from);
    const planet = game.map.planets[targetId];
    if (side && planet) await chat.publishNpc(officer(side), lineFor(game, 'planetCaptured', side, { 星球名: planet.name, target: planet.name }, LOSS[side]), { systemId: planet.systemId });
  });
  game.events.on('npcLocalLine', async ({ systemId, stationId, speaker, text }) => {
    await chat.publishNpc({ charId: speaker.id, name: speaker.name, npc: true }, text, { systemId, stationId });
  });
  game.events.on('npcFactionLine', async ({ faction, template, values }) => {
    const text = lineFor(game, template, faction, values);
    if (text) await chat.publishNpc(officer(faction), text, { faction });
  });
  game.events.on('fleetArrived', async ({ fleetId, systemId }) => {
    if (![...game.sessions.values()].some((s) => s.systemId === systemId && s.helloDone && !s.closed)) return;
    const wave = (await punitiveWaves(game.db, [fleetId])).get(fleetId);
    if (wave == null) return;
    const fleet = await fleetById(game.db, fleetId);
    const owner = fleet ? decodeFleetOwner(fleet.owner_type, fleet.owner_id) : null;
    if (owner?.type !== 'npcFaction') return;
    const system = game.map.systems[systemId];
    const planetId = fleet?.orders[0]?.planetId ?? system?.capitalPlanetId;
    const planet = planetId != null ? game.map.planets[planetId] : null;
    const text = lineFor(game, 'punitiveFleetArrived', owner.faction, { 编号: wave, 星球名: planet?.name ?? system?.name ?? systemId });
    if (text) await chat.publishNpc({ charId: -40_000_000_000 - fleetId, name: fleet!.name, npc: true }, text, { systemId });
  });
}
